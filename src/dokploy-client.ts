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
  DokployStreamExecRequest,
  DokployStreamExecResult,
  SocketFactory,
  SocketLike,
} from "./types.js";

/** Largest single file transfer; larger files are moved as numbered parts. */
export const TRANSFER_PART_BYTES = 8 * 1024 * 1024;
/** Dokploy caps a single readFile/writeFile at 10 MiB. */
export const DOKPLOY_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Each call on a remote server opens an SSH connection on Dokploy's side. */
export const MAX_CONCURRENT_TRANSFERS = 4;

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const CREATE_REQUEST_TIMEOUT_MS = 300_000;
const EXEC_REQUEST_MARGIN_MS = 30_000;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const MAX_HTTP_EXEC_TIMEOUT_MS = 600_000;
const STREAM_GUARD_MS = 30_000;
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

export interface DokployClientOptions {
  config: Pick<DokployDriverConfig, "dokployUrl" | "apiKey" | "workdir">;
  fetch?: typeof fetch;
  socketFactory?: SocketFactory;
  requestTimeoutMs?: number;
  maxConcurrentTransfers?: number;
  streamGuardMs?: number;
}

function defaultSocketFactory(url: string, init: { headers: Record<string, string> }): SocketLike {
  // Node's built-in WebSocket (undici) accepts a headers option, which is how the
  // x-api-key header reaches the handshake without an extra dependency.
  const Ctor = (globalThis as unknown as { WebSocket?: new (url: string, init: unknown) => SocketLike }).WebSocket;
  if (!Ctor) throw new Error("This Node.js runtime has no built-in WebSocket (Node 22 or newer is required).");
  return new Ctor(url, { headers: init.headers });
}

export function createDokployClient(options: DokployClientOptions) {
  const { apiKey } = options.config;
  const baseUrl = options.config.dokployUrl.trim().replace(/\/+$/, "");
  const stagingDir = path.posix.join(options.config.workdir, ".paperclip");
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const socketFactory = options.socketFactory ?? defaultSocketFactory;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const transferParallelism = options.maxConcurrentTransfers ?? MAX_CONCURRENT_TRANSFERS;
  const streamGuardMs = options.streamGuardMs ?? STREAM_GUARD_MS;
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
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(input.body ?? {}) : undefined,
        signal: AbortSignal.timeout(input.timeoutMs ?? requestTimeoutMs),
      });
      text = await response.text();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw apiError(procedure, 0, `request failed (${message})`);
    }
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
    const timeoutMs = Math.min(req.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, MAX_HTTP_EXEC_TIMEOUT_MS);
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
    if (bytes.byteLength > DOKPLOY_MAX_FILE_BYTES) {
      throw new Error(`Dokploy files are capped at ${DOKPLOY_MAX_FILE_BYTES} bytes; use uploadFile for larger data.`);
    }
    await limit(() =>
      request("POST", "sandbox.writeFile", {
        body: {
          sandboxId,
          path: remotePath,
          content: Buffer.from(bytes).toString("base64"),
          encoding: "base64",
        },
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
   * Streams a sandbox file to `sink` in order. Files of at most 8 MiB are one readFile;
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

  function streamUrl(sandboxId: string): string {
    const wsBase = baseUrl.replace(/^http/i, "ws");
    return `${wsBase}/sandbox-exec?${new URLSearchParams({ sandboxId }).toString()}`;
  }

  function decodeMessage(data: unknown): string | null {
    if (typeof data === "string") return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
    return null;
  }

  function execStream(sandboxId: string, req: DokployStreamExecRequest): Promise<DokployStreamExecResult> {
    const procedure = "sandbox-exec";
    return new Promise((resolve, reject) => {
      let settled = false;
      let socket: SocketLike | undefined;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const result = (exitCode: number, timedOut: boolean): DokployStreamExecResult => ({
        exitCode,
        timedOut,
        streamedStdoutBytes: stdoutBytes,
        streamedStderrBytes: stderrBytes,
      });
      const finish = (settle: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        try {
          socket?.close();
        } catch {
          // already closed
        }
        settle();
      };
      // Dokploy enforces timeoutMs itself; this only covers a server that never answers.
      const guard = setTimeout(
        () => finish(() => resolve(result(124, true))),
        req.timeoutMs + streamGuardMs,
      );
      try {
        socket = socketFactory(streamUrl(sandboxId), { headers: { "x-api-key": apiKey } });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        finish(() => reject(apiError(procedure, 0, `could not open the WebSocket (${message})`)));
        return;
      }
      socket.addEventListener("open", () => {
        try {
          socket?.send(JSON.stringify({ type: "exec", cmd: req.cmd, timeoutMs: req.timeoutMs }));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          finish(() => reject(apiError(procedure, 0, `could not send the command (${message})`)));
        }
      });
      socket.addEventListener("message", (event: { data?: unknown }) => {
        const raw = decodeMessage(event.data);
        if (raw === null) return;
        let message: unknown;
        try {
          message = JSON.parse(raw);
        } catch {
          return;
        }
        if (!isRecord(message)) return;
        const type = message.type;
        const data = message.data;
        if ((type === "stdout" || type === "stderr") && typeof data === "string") {
          const bytes = Buffer.byteLength(data, "utf8");
          if (type === "stdout") stdoutBytes += bytes;
          else stderrBytes += bytes;
          try {
            req.onOutput?.(type, data);
          } catch {
            // a failing log sink must not abort the command
          }
        } else if (type === "exit") {
          const timedOut = message.timedOut === true;
          const exitCode = typeof message.exitCode === "number" ? message.exitCode : timedOut ? 124 : 1;
          finish(() => resolve(result(exitCode, timedOut)));
        } else if (type === "error") {
          const detail = typeof message.message === "string" ? message.message : "the server reported an error";
          finish(() => reject(apiError(procedure, 0, detail)));
        }
      });
      socket.addEventListener("error", (event: { message?: unknown }) => {
        const detail = typeof event?.message === "string" ? event.message : "connection error";
        finish(() => reject(apiError(procedure, 0, `WebSocket failed (${detail})`)));
      });
      socket.addEventListener("close", () => {
        finish(() => reject(apiError(procedure, 0, "the connection closed before the command finished")));
      });
    });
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
    execStream,
    writeFile,
    readFile,
    uploadFile,
    downloadFile,
    readBytes,
  };
}

export type DokployClient = ReturnType<typeof createDokployClient>;
