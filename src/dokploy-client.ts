import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type {
  ByteSource,
  DokployCreateSandboxInput,
  DokployCreateSandboxResult,
  DokployDriverConfig,
  DokployExecRequest,
  DokployExecResult,
  DokploySandboxInfo,
} from "./types.js";

/** Largest single file transfer; larger files are moved as numbered parts. */
export const TRANSFER_PART_BYTES = 4 * 1024 * 1024;
/**
 * Dokploy rejects request bodies over about 10 MiB (413). The cap is on the encoded request body,
 * not the raw file: measured live, a 7 MiB file (9.3 MiB as base64) is accepted and an 8 MiB file
 * (10.7 MiB as base64) is refused, so the limit sits between 9.3 and 10.7 MiB.
 */
export const DOKPLOY_MAX_REQUEST_BYTES = 10 * 1024 * 1024;
/** Largest base64 content writeFile sends; leaves room under the cap for the JSON envelope. */
const MAX_ENCODED_CONTENT_BYTES = 9 * 1024 * 1024;
/** Each call on a remote server opens an SSH connection on Dokploy's side. */
export const MAX_CONCURRENT_TRANSFERS = 4;

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const CREATE_REQUEST_TIMEOUT_MS = 300_000;
const EXEC_REQUEST_MARGIN_MS = 30_000;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
/** Dokploy runs no single exec call longer than this. */
export const MAX_DOKPLOY_EXEC_TIMEOUT_MS = 600_000;
const DD_BLOCK_BYTES = 1024 * 1024;

export class DokployApiError extends Error {
  readonly status: number;
  readonly procedure: string;

  constructor(message: string, input: { status: number; procedure: string }) {
    super(message);
    this.name = "DokployApiError";
    this.status = input.status;
    this.procedure = input.procedure;
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function bufferSource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createLimiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function limit<T>(work: () => Promise<T>): Promise<T> {
    if (active >= max) {
      // The releasing call hands its slot straight to the next waiter.
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

export async function runPool(count: number, concurrency: number, work: (index: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(concurrency, count) }, async () => {
    while (!failed) {
      const index = next++;
      if (index >= count) return;
      try {
        await work(index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
}

/** One finished Dokploy HTTP call. Carries no URL, id, path, argument or content. */
export interface DokployCallEvent {
  procedure: string;
  ms: number;
  requestBytes: number;
  responseBytes: number;
  ok: boolean;
}

export interface DokployClientOptions {
  config: Pick<DokployDriverConfig, "dokployUrl" | "apiKey" | "workdir" | "stagingDir">;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  maxConcurrentTransfers?: number;
  /** Called once after every Dokploy HTTP call, successful or not. */
  onCall?: (event: DokployCallEvent) => void;
}

export function createDokployClient(options: DokployClientOptions) {
  const { apiKey } = options.config;
  const baseUrl = options.config.dokployUrl.trim().replace(/\/+$/, "");
  const stagingDir = options.config.stagingDir;
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const transferParallelism = options.maxConcurrentTransfers ?? MAX_CONCURRENT_TRANSFERS;
  const limit = createLimiter(transferParallelism);

  function redact(text: string): string {
    return apiKey.length > 0 ? text.split(apiKey).join("[redacted]") : text;
  }

  function apiError(procedure: string, status: number, detail: string): DokployApiError {
    const suffix = detail.trim().length > 0 ? `: ${redact(detail.trim()).slice(0, 500)}` : "";
    return new DokployApiError(
      `Dokploy ${procedure} failed${status > 0 ? ` with status ${status}` : ""}${suffix}`,
      { status, procedure },
    );
  }

  function malformed(procedure: string, what: string): DokployApiError {
    return new DokployApiError(`Dokploy ${procedure} returned a malformed reply: ${what}.`, { status: 200, procedure });
  }

  function errorDetail(text: string): string {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        for (const key of ["message", "error"]) {
          const value = parsed[key];
          if (typeof value === "string" && value.length > 0) return value;
        }
      }
    } catch {
      // not JSON: fall through to the raw text
    }
    return text;
  }

  async function request(
    method: "GET" | "POST",
    procedure: string,
    input: { query?: Record<string, string>; body?: Record<string, unknown>; timeoutMs?: number },
  ): Promise<string> {
    let url = `${baseUrl}/api/${procedure}`;
    if (input.query) url += `?${new URLSearchParams(input.query).toString()}`;
    const headers: Record<string, string> = { "x-api-key": apiKey, accept: "application/json" };
    if (method === "POST") headers["content-type"] = "application/json";
    const requestBody = method === "POST" ? JSON.stringify(input.body ?? {}) : undefined;
    const requestBytes = requestBody === undefined ? 0 : Buffer.byteLength(requestBody);
    const startedAt = Date.now();
    const report = (responseBytes: number, ok: boolean) => {
      try {
        options.onCall?.({ procedure, ms: Date.now() - startedAt, requestBytes, responseBytes, ok });
      } catch {
        // a broken observer must not fail the call
      }
    };
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: requestBody,
        signal: AbortSignal.timeout(input.timeoutMs ?? requestTimeoutMs),
      });
      text = await response.text();
    } catch (error) {
      report(0, false);
      const message = error instanceof Error ? error.message : String(error);
      throw apiError(procedure, 0, `request failed (${message})`);
    }
    report(Buffer.byteLength(text), response.ok);
    if (!response.ok) throw apiError(procedure, response.status, errorDetail(text));
    return text;
  }

  function parseRecord(procedure: string, text: string): Record<string, unknown> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw malformed(procedure, "the body is not JSON");
    }
    if (!isRecord(parsed)) throw malformed(procedure, "the body is not an object");
    return parsed;
  }

  async function exec(sandboxId: string, req: DokployExecRequest): Promise<DokployExecResult> {
    const procedure = "sandbox.exec";
    // The one place every exec timeoutMs is clamped to what Dokploy accepts.
    const timeoutMs = Math.max(1, Math.min(req.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, MAX_DOKPLOY_EXEC_TIMEOUT_MS));
    const text = await limit(() =>
      request("POST", procedure, {
        body: {
          sandboxId,
          cmd: req.cmd,
          ...(req.cwd ? { cwd: req.cwd } : {}),
          ...(req.env ? { env: req.env } : {}),
          timeoutMs,
        },
        timeoutMs: timeoutMs + EXEC_REQUEST_MARGIN_MS,
      }),
    );
    const body = parseRecord(procedure, text);
    const timedOut = body.timedOut === true;
    const exitCode = typeof body.exitCode === "number" ? body.exitCode : timedOut ? 124 : null;
    if (exitCode === null) throw malformed(procedure, "exitCode is missing");
    for (const key of ["stdout", "stderr"]) {
      if (body[key] !== undefined && typeof body[key] !== "string") throw malformed(procedure, `${key} is not a string`);
    }
    return {
      stdout: typeof body.stdout === "string" ? body.stdout : "",
      stderr: typeof body.stderr === "string" ? body.stderr : "",
      exitCode,
      timedOut,
      truncated: body.truncated === true,
    };
  }

  async function runChecked(sandboxId: string, cmd: string, label: string): Promise<DokployExecResult> {
    const result = await exec(sandboxId, { cmd });
    if (result.timedOut) throw new Error(`Dokploy ${label} timed out.`);
    if (result.exitCode !== 0) {
      const detail = redact(`${result.stderr}${result.stdout}`.trim().slice(-2_000));
      throw new Error(`Dokploy ${label} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
    }
    return result;
  }

  async function writeFile(sandboxId: string, remotePath: string, bytes: Uint8Array): Promise<void> {
    const content = Buffer.from(bytes).toString("base64");
    if (content.length > MAX_ENCODED_CONTENT_BYTES) {
      throw new Error(
        `Dokploy rejects request bodies over about ${DOKPLOY_MAX_REQUEST_BYTES} bytes; ` +
          `a write of ${content.length} base64 bytes is too large. Use uploadFile for larger data.`,
      );
    }
    await limit(() =>
      request("POST", "sandbox.writeFile", {
        body: { sandboxId, path: remotePath, content, encoding: "base64" },
      }),
    );
  }

  async function readFile(sandboxId: string, remotePath: string): Promise<Uint8Array> {
    const procedure = "sandbox.readFile";
    const text = await limit(() =>
      request("GET", procedure, { query: { sandboxId, path: remotePath, encoding: "base64" } }),
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw malformed(procedure, "the body is not JSON");
    }
    const content = typeof parsed === "string" ? parsed : isRecord(parsed) ? parsed.content : undefined;
    if (typeof content !== "string") throw malformed(procedure, "content is missing");
    return Buffer.from(content, "base64");
  }

  async function uploadFile(sandboxId: string, remotePath: string, source: ByteSource): Promise<void> {
    if (source.size <= TRANSFER_PART_BYTES) {
      await writeFile(sandboxId, remotePath, await source.read(0, source.size));
      return;
    }
    const token = randomUUID();
    const partPaths: string[] = [];
    const partCount = Math.ceil(source.size / TRANSFER_PART_BYTES);
    for (let index = 0; index < partCount; index += 1) {
      partPaths.push(path.posix.join(stagingDir, `part-${token}-${index}`));
    }
    const joined = `${remotePath}.paperclip-join.${token}`;
    try {
      await runChecked(sandboxId, `mkdir -p ${shellQuote(stagingDir)}`, "staging directory setup");
      await runPool(partCount, transferParallelism, async (index) => {
        const offset = index * TRANSFER_PART_BYTES;
        const bytes = await source.read(offset, Math.min(TRANSFER_PART_BYTES, source.size - offset));
        await writeFile(sandboxId, partPaths[index]!, bytes);
      });
      // One exec joins the parts; the file only counts as written once its sha256 matches.
      const script = [
        `mkdir -p ${shellQuote(path.posix.dirname(remotePath))}`,
        `cat ${partPaths.map(shellQuote).join(" ")} > ${shellQuote(joined)}`,
        `[ "$(sha256sum < ${shellQuote(joined)} | cut -d' ' -f1)" = ${shellQuote(source.sha256)} ]`,
        `mv -f ${shellQuote(joined)} ${shellQuote(remotePath)}`,
      ].join(" && ");
      await runChecked(
        sandboxId,
        `${script} || { rm -f ${shellQuote(joined)}; echo "sha256 check or join failed" >&2; exit 1; }`,
        "multipart upload join",
      );
    } finally {
      await exec(sandboxId, { cmd: `rm -f -- ${partPaths.map(shellQuote).join(" ")}` }).catch(() => undefined);
    }
  }

  /**
   * Streams a sandbox file to `sink` in order. Files of at most 4 MiB are one readFile;
   * larger ones are split in the sandbox, read part by part and checked against the sandbox's
   * own sha256. The sink has already seen the bytes when a mismatch is reported, so callers
   * write to a staging file and only keep it when this resolves.
   */
  async function downloadFile(
    sandboxId: string,
    remotePath: string,
    sink: (chunk: Uint8Array) => Promise<void>,
    opts?: { sizeHint?: number },
  ): Promise<number> {
    if (opts?.sizeHint !== undefined && opts.sizeHint <= TRANSFER_PART_BYTES) {
      let bytes: Uint8Array | null = null;
      try {
        bytes = await readFile(sandboxId, remotePath);
      } catch {
        bytes = null; // the hint may have been wrong: use the sized path below
      }
      if (bytes) {
        await sink(bytes);
        return bytes.byteLength;
      }
    }
    const sized = await runChecked(sandboxId, `wc -c < ${shellQuote(remotePath)}`, "file size query");
    const size = Number.parseInt(sized.stdout.trim(), 10);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Dokploy file size query returned an unexpected value.");
    if (size <= TRANSFER_PART_BYTES) {
      const bytes = await readFile(sandboxId, remotePath);
      await sink(bytes);
      return bytes.byteLength;
    }

    const token = randomUUID();
    const partCount = Math.ceil(size / TRANSFER_PART_BYTES);
    const blocksPerPart = TRANSFER_PART_BYTES / DD_BLOCK_BYTES;
    const partPath = (index: number) => path.posix.join(stagingDir, `dl-${token}-${index}`);
    const partPaths = Array.from({ length: partCount }, (_, index) => partPath(index));
    try {
      const split = await runChecked(
        sandboxId,
        [
          `mkdir -p ${shellQuote(stagingDir)}`,
          `i=0`,
          `while [ "$i" -lt ${partCount} ]; do dd if=${shellQuote(remotePath)} of=${shellQuote(path.posix.join(stagingDir, `dl-${token}-`))}$i bs=${DD_BLOCK_BYTES} skip=$((i*${blocksPerPart})) count=${blocksPerPart} 2>/dev/null || exit 1; i=$((i+1)); done`,
          `sha256sum < ${shellQuote(remotePath)} | cut -d' ' -f1`,
        ].join(" && "),
        "file split",
      );
      const remoteHash = split.stdout.trim();
      const hash = createHash("sha256");
      const pending = new Map<number, Promise<Uint8Array>>();
      let nextToStart = 0;
      const startMore = () => {
        while (nextToStart < partCount && pending.size < transferParallelism) {
          const index = nextToStart++;
          const promise = readFile(sandboxId, partPaths[index]!);
          promise.catch(() => undefined);
          pending.set(index, promise);
        }
      };
      let total = 0;
      for (let index = 0; index < partCount; index += 1) {
        startMore();
        const bytes = await pending.get(index)!;
        pending.delete(index);
        hash.update(bytes);
        total += bytes.byteLength;
        await sink(bytes);
      }
      if (total !== size || hash.digest("hex") !== remoteHash) {
        throw new Error("Dokploy multipart download failed its sha256 check.");
      }
      return total;
    } finally {
      await exec(sandboxId, { cmd: `rm -f -- ${partPaths.map(shellQuote).join(" ")}` }).catch(() => undefined);
    }
  }

  async function readBytes(sandboxId: string, remotePath: string, sizeHint?: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    await downloadFile(
      sandboxId,
      remotePath,
      async (chunk) => {
        chunks.push(chunk);
      },
      { sizeHint },
    );
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
  }

  return {
    async createSandbox(input: DokployCreateSandboxInput): Promise<DokployCreateSandboxResult> {
      const procedure = "sandbox.create";
      const body: Record<string, unknown> = {
        image: input.image,
        name: input.name,
        cpu: input.cpu,
        memoryMb: input.memoryMb,
        timeoutMs: input.timeoutMs,
        maxLifetimeMs: input.maxLifetimeMs,
        networkMode: input.networkMode,
        workdir: input.workdir,
      };
      if (input.runtime) body.runtime = input.runtime;
      if (input.serverId) body.serverId = input.serverId;
      if (input.envVars) body.envVars = input.envVars;
      if (input.pidsLimit !== undefined) body.pidsLimit = input.pidsLimit;
      const text = await request("POST", procedure, { body, timeoutMs: CREATE_REQUEST_TIMEOUT_MS });
      const parsed = parseRecord(procedure, text);
      if (typeof parsed.sandboxId !== "string" || parsed.sandboxId.length === 0) {
        throw malformed(procedure, "sandboxId is missing");
      }
      return { sandboxId: parsed.sandboxId };
    },

    async getSandbox(sandboxId: string): Promise<DokploySandboxInfo> {
      const procedure = "sandbox.one";
      const text = await request("GET", procedure, { query: { sandboxId } });
      const parsed = parseRecord(procedure, text);
      return {
        sandboxId: typeof parsed.sandboxId === "string" ? parsed.sandboxId : sandboxId,
        status: typeof parsed.status === "string" ? parsed.status : null,
      };
    },

    async setTimeout(sandboxId: string, timeoutMs: number): Promise<void> {
      await request("POST", "sandbox.setTimeout", { body: { sandboxId, timeoutMs } });
    },

    async killSandbox(sandboxId: string): Promise<void> {
      await request("POST", "sandbox.kill", { body: { sandboxId } });
    },

    async removeSandbox(sandboxId: string): Promise<void> {
      await request("POST", "sandbox.remove", { body: { sandboxId } });
    },

    exec,
    runChecked,
    writeFile,
    readFile,
    uploadFile,
    downloadFile,
    readBytes,
  };
}

export type DokployClient = ReturnType<typeof createDokployClient>;
