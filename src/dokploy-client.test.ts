import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DokployApiError,
  MAX_CONCURRENT_TRANSFERS,
  TRANSFER_PART_BYTES,
  bufferSource,
  createDokployClient,
} from "./dokploy-client.js";
import type { SocketFactory, SocketLike } from "./types.js";

const KEY = "test-secret-key-123";
const MIB = 1024 * 1024;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function runShell(cmd: string, cwd?: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", cmd], { cwd });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("close", (code) =>
      resolve({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        exitCode: code ?? 1,
      }),
    );
  });
}

interface FakeCall {
  procedure: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
  query: Record<string, string>;
}

/** In-process Dokploy API: sandbox paths are real paths on this machine and exec runs a real `sh -c`. */
class FakeDokploy {
  calls: FakeCall[] = [];
  readSizes: number[] = [];

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const procedure = url.pathname.replace(/^.*\/api\//, "");
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const query = Object.fromEntries(url.searchParams.entries());
    this.calls.push({ procedure, method: init?.method ?? "GET", headers: new Headers(init?.headers), body, query });
    switch (procedure) {
      case "sandbox.create":
        return json({ sandboxId: "sbx-1" });
      case "sandbox.one":
        return json({ sandboxId: query.sandboxId, status: "running" });
      case "sandbox.setTimeout":
      case "sandbox.kill":
      case "sandbox.remove":
        return json({ success: true });
      case "sandbox.exec": {
        const result = await runShell(String(body.cmd), body.cwd as string | undefined);
        return json({ ...result, timedOut: false, truncated: false });
      }
      case "sandbox.writeFile": {
        const target = String(body.path);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, Buffer.from(String(body.content), "base64"));
        return json({ success: true });
      }
      case "sandbox.readFile": {
        const bytes = await fs.readFile(query.path!).catch(() => null);
        if (!bytes) return json({ message: "not found" }, 404);
        if (bytes.byteLength > 10 * MIB) return json({ message: "file too large" }, 413);
        this.readSizes.push(bytes.byteLength);
        return json({ content: bytes.toString("base64") });
      }
      default:
        return json({ message: "unknown procedure" }, 404);
    }
  };

  callsTo(procedure: string): FakeCall[] {
    return this.calls.filter((call) => call.procedure === procedure);
  }
}

class ScriptedSocket implements SocketLike {
  static seen: Array<{ url: string; headers: Record<string, string> }> = [];
  private listeners: Record<string, Array<(event: unknown) => void>> = {};
  sent: unknown[] = [];

  constructor(
    url: string,
    init: { headers: Record<string, string> },
    private readonly replies: unknown[],
  ) {
    ScriptedSocket.seen.push({ url, headers: init.headers });
    setTimeout(() => this.emit("open", {}), 0);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
    for (const reply of this.replies) this.emit("message", { data: JSON.stringify(reply) });
  }

  close(): void {}

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }
}

let tmp: string;
let fake: FakeDokploy;

function clientFor(overrides: { socketFactory?: SocketFactory; maxConcurrentTransfers?: number } = {}) {
  return createDokployClient({
    config: { dokployUrl: "https://dokploy.test/", apiKey: KEY, workdir: path.join(tmp, "home") },
    fetch: fake.fetch as typeof fetch,
    ...overrides,
  });
}

function patternBytes(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + (index >> 8)) & 0xff;
  return bytes;
}

describe("Dokploy client", () => {
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dokploy-client-test-"));
    fake = new FakeDokploy();
    ScriptedSocket.seen = [];
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("sends the api key header on every call", async () => {
    const socketFactory: SocketFactory = (url, init) =>
      new ScriptedSocket(url, init, [{ type: "stdout", data: "hi\n" }, { type: "exit", exitCode: 0, timedOut: false }]);
    const client = clientFor({ socketFactory });
    const file = path.join(tmp, "f.txt");

    await client.createSandbox({
      image: "node:24",
      name: "pc-run-1",
      cpu: 2,
      memoryMb: 4096,
      timeoutMs: 1_800_000,
      maxLifetimeMs: 86_400_000,
      networkMode: "internet",
      workdir: "/home/user",
    });
    await client.getSandbox("sbx-1");
    await client.setTimeout("sbx-1", 1000);
    await client.exec("sbx-1", { cmd: "true" });
    await client.writeFile("sbx-1", file, Buffer.from("x"));
    await client.readFile("sbx-1", file);
    await client.killSandbox("sbx-1");
    await client.removeSandbox("sbx-1");
    const streamed = await client.execStream("sbx-1", { cmd: "echo hi", timeoutMs: 5_000 });

    expect(fake.calls).toHaveLength(8);
    for (const call of fake.calls) {
      expect(call.headers.get("x-api-key")).toBe(KEY);
    }
    expect(ScriptedSocket.seen).toEqual([
      { url: "wss://dokploy.test/sandbox-exec?sandboxId=sbx-1", headers: { "x-api-key": KEY } },
    ]);
    expect(streamed).toEqual({ exitCode: 0, timedOut: false, streamedStdoutBytes: 3, streamedStderrBytes: 0 });
    expect(fake.callsTo("sandbox.one")[0]).toMatchObject({ method: "GET", query: { sandboxId: "sbx-1" } });
    expect(fake.callsTo("sandbox.create")[0]).toMatchObject({ method: "POST" });
  });

  it("turns a non-2xx reply into a DokployApiError without the api key", async () => {
    const failing = createDokployClient({
      config: { dokployUrl: "https://dokploy.test", apiKey: KEY, workdir: "/home/user" },
      fetch: (async () => json({ message: `invalid key ${KEY}` }, 401)) as typeof fetch,
    });
    const error = await failing
      .createSandbox({
        image: "node:24",
        name: "n",
        cpu: 1,
        memoryMb: 512,
        timeoutMs: 1,
        maxLifetimeMs: 1,
        networkMode: "internet",
        workdir: "/home/user",
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DokployApiError);
    const apiError = error as DokployApiError;
    expect(apiError.status).toBe(401);
    expect(apiError.procedure).toBe("sandbox.create");
    expect(apiError.message).toContain("401");
    expect(apiError.message).not.toContain(KEY);
    expect(JSON.stringify({ ...apiError, message: apiError.message, stack: apiError.stack })).not.toContain(KEY);
  });

  it("keeps the api key out of network and malformed-reply errors", async () => {
    const unreachable = createDokployClient({
      config: { dokployUrl: "https://dokploy.test", apiKey: KEY, workdir: "/home/user" },
      fetch: (async () => {
        throw new Error(`connect failed for ${KEY}`);
      }) as typeof fetch,
    });
    const networkError = (await unreachable.getSandbox("sbx-1").catch((caught: unknown) => caught)) as DokployApiError;
    expect(networkError).toBeInstanceOf(DokployApiError);
    expect(networkError.status).toBe(0);
    expect(networkError.message).not.toContain(KEY);

    const garbled = createDokployClient({
      config: { dokployUrl: "https://dokploy.test", apiKey: KEY, workdir: "/home/user" },
      fetch: (async () => new Response("<html>oops</html>", { status: 200 })) as typeof fetch,
    });
    await expect(garbled.getSandbox("sbx-1")).rejects.toBeInstanceOf(DokployApiError);
  });

  it("writes a file larger than 8 MiB in parts and checks its sha256", async () => {
    const client = clientFor();
    const bytes = patternBytes(17 * MIB);
    const target = path.join(tmp, "uploads", "big.bin");

    await client.uploadFile("sbx-1", target, bufferSource(bytes));

    expect(createHash("sha256").update(await fs.readFile(target)).digest("hex")).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    const writes = fake.callsTo("sandbox.writeFile");
    expect(writes).toHaveLength(3);
    for (const write of writes) {
      expect(Buffer.from(String(write.body.content), "base64").byteLength).toBeLessThanOrEqual(TRANSFER_PART_BYTES);
    }
    const joins = fake.callsTo("sandbox.exec").filter((call) => String(call.body.cmd).includes("sha256sum"));
    expect(joins).toHaveLength(1);
    expect(String(joins[0]!.body.cmd)).toContain("cat ");
    expect(String(joins[0]!.body.cmd)).toContain(createHash("sha256").update(bytes).digest("hex"));
    expect(await fs.readdir(path.join(tmp, "home", ".paperclip"))).toEqual([]);
    expect((await fs.readdir(path.dirname(target))).sort()).toEqual(["big.bin"]);
  });

  it("does not keep a multipart upload whose sha256 does not match", async () => {
    const client = clientFor();
    const bytes = patternBytes(9 * MIB);
    const target = path.join(tmp, "uploads", "bad.bin");
    const source = { ...bufferSource(bytes), sha256: "0".repeat(64) };

    await expect(client.uploadFile("sbx-1", target, source)).rejects.toThrow(/multipart upload join failed/);

    await expect(fs.stat(target)).rejects.toThrow();
    expect(await fs.readdir(path.dirname(target))).toEqual([]);
    expect(await fs.readdir(path.join(tmp, "home", ".paperclip"))).toEqual([]);
  });

  it("reads a file larger than 8 MiB in parts", async () => {
    const client = clientFor();
    const bytes = patternBytes(17 * MIB);
    const source = path.join(tmp, "remote", "big.bin");
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.writeFile(source, bytes);

    const chunks: Uint8Array[] = [];
    const total = await client.downloadFile("sbx-1", source, async (chunk) => {
      chunks.push(chunk);
    });

    expect(total).toBe(bytes.byteLength);
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    expect(fake.readSizes).toHaveLength(3);
    expect(Math.max(...fake.readSizes)).toBeLessThanOrEqual(TRANSFER_PART_BYTES);
    expect(await fs.readdir(path.join(tmp, "home", ".paperclip"))).toEqual([]);
  });

  it("reads a small file with a single readFile when the size hint allows it", async () => {
    const client = clientFor();
    const source = path.join(tmp, "small.bin");
    await fs.writeFile(source, Buffer.from([0, 1, 2, 0, 255]));

    const bytes = await client.readBytes("sbx-1", source, 5);

    expect(Buffer.from(bytes)).toEqual(Buffer.from([0, 1, 2, 0, 255]));
    expect(fake.callsTo("sandbox.readFile")).toHaveLength(1);
    expect(fake.callsTo("sandbox.exec")).toHaveLength(0);
  });

  it("keeps at most 4 transfers in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    const slow = createDokployClient({
      config: { dokployUrl: "https://dokploy.test", apiKey: KEY, workdir: "/home/user" },
      fetch: (async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return json({ success: true });
      }) as typeof fetch,
    });

    await Promise.all(Array.from({ length: 12 }, (_, index) => slow.writeFile("sbx-1", `/f/${index}`, Buffer.from("x"))));

    expect(MAX_CONCURRENT_TRANSFERS).toBe(4);
    expect(peak).toBe(4);
  });

  it("maps http to ws for local instances and cuts off a server that never answers", async () => {
    const urls: string[] = [];
    const socketFactory: SocketFactory = (url, init) => {
      urls.push(url);
      return new ScriptedSocket(url, init, []);
    };
    const local = createDokployClient({
      config: { dokployUrl: "http://localhost:3000", apiKey: KEY, workdir: "/home/user" },
      socketFactory,
      streamGuardMs: 20,
    });

    const result = await local.execStream("sbx-9", { cmd: "sleep 100", timeoutMs: 20 });

    expect(urls).toEqual(["ws://localhost:3000/sandbox-exec?sandboxId=sbx-9"]);
    // A server that never answers is cut off after timeoutMs plus the guard and reported as timed out.
    expect(result).toMatchObject({ exitCode: 124, timedOut: true });
  });
});
