import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DokployApiError, createDokployClient } from "./dokploy-client.js";
import {
  buildRemoteExtractCommand,
  buildRemoteTarCommand,
  performSyncIn,
  performSyncOut,
  type FileSyncBridge,
  type FileSyncContext,
} from "./file-sync.js";

const KEY = "test-secret-key-123";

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

/** In-process Dokploy API: sandbox paths are real paths under the test's temp dir and exec runs a real `sh -c`. */
function fakeFetch(): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const procedure = url.pathname.replace(/^.*\/api\//, "");
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const query = Object.fromEntries(url.searchParams.entries());
    if (procedure === "sandbox.exec") {
      const result = await runShell(String(body.cmd), body.cwd as string | undefined);
      return json({ ...result, timedOut: false, truncated: false });
    }
    if (procedure === "sandbox.writeFile") {
      const target = String(body.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, Buffer.from(String(body.content), "base64"));
      return json({ success: true });
    }
    if (procedure === "sandbox.readFile") {
      const bytes = await fs.readFile(query.path!).catch(() => null);
      return bytes ? json({ content: bytes.toString("base64") }) : json({ message: "not found" }, 404);
    }
    return json({ message: "unknown procedure" }, 404);
  }) as typeof fetch;
}

let dokployCalls: string[] = [];
let tmp: string;
let sandboxRoot: string;

function realContext(overrides: Partial<FileSyncContext> = {}): FileSyncContext {
  const client = createDokployClient({
    config: { dokployUrl: "https://dokploy.test", apiKey: KEY, workdir: path.join(sandboxRoot, "home") },
    fetch: fakeFetch(),
    onCall: (event) => dokployCalls.push(event.procedure),
  });
  return {
    bridge: client,
    providerLeaseId: "sbx-1",
    commandCwd: "/",
    timeoutMs: 60_000,
    stagingDir: path.join(sandboxRoot, "home", ".paperclip"),
    sleep: async () => undefined,
    ...overrides,
  };
}

function okExec() {
  return { stdout: "", stderr: "", exitCode: 0, timedOut: false, truncated: false };
}

function mockContext(bridge: Partial<FileSyncBridge>): FileSyncContext {
  return {
    bridge: {
      exec: vi.fn().mockResolvedValue(okExec()),
      uploadFile: vi.fn().mockResolvedValue(undefined),
      downloadFile: vi.fn().mockResolvedValue(0),
      ...bridge,
    } as FileSyncBridge,
    providerLeaseId: "sbx-1",
    commandCwd: "/",
    timeoutMs: 60_000,
    stagingDir: "/home/user/.paperclip",
    sleep: async () => undefined,
  };
}

describe("Dokploy file sync", () => {
  beforeEach(async () => {
    dokployCalls = [];
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dokploy-sync-test-"));
    sandboxRoot = path.join(tmp, "sandbox");
    await fs.mkdir(sandboxRoot, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("sync in uploads the workspace archive and extracts it", async () => {
    const hostWorkspace = path.join(tmp, "host-workspace");
    await fs.mkdir(path.join(hostWorkspace, "sub"), { recursive: true });
    await fs.writeFile(path.join(hostWorkspace, "a.txt"), "alpha\n");
    await fs.writeFile(path.join(hostWorkspace, "sub", "b.bin"), Buffer.from([0, 1, 0, 255]));
    const target = path.join(sandboxRoot, "workspace");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "stale.txt"), "left over");

    const result = await performSyncIn(realContext(), [
      { operationId: "op-1", files: [{ sourcePath: hostWorkspace, targetPath: target, kind: "directory" }] },
    ]);

    expect(result.operations).toHaveLength(1);
    expect(result.operations[0]).toMatchObject({ operationId: "op-1", filesTransferred: 1 });
    expect(result.operations[0]!.bytesTransferred).toBeGreaterThan(0);
    expect(await fs.readFile(path.join(target, "a.txt"), "utf8")).toBe("alpha\n");
    expect(await fs.readFile(path.join(target, "sub", "b.bin"))).toEqual(Buffer.from([0, 1, 0, 255]));
    await expect(fs.stat(path.join(target, "stale.txt"))).rejects.toThrow();
    expect(await fs.readdir(path.join(sandboxRoot, "home", ".paperclip"))).toEqual([]);
  });

  it("sync in of a small directory is one Dokploy call", async () => {
    const hostDir = path.join(tmp, "small-dir");
    await fs.mkdir(hostDir, { recursive: true });
    await fs.writeFile(path.join(hostDir, "one.txt"), "one\n");
    await fs.writeFile(path.join(hostDir, "two.txt"), "two\n");
    const target = path.join(sandboxRoot, "small-target");

    await performSyncIn(realContext(), [
      { operationId: "op-small", files: [{ sourcePath: hostDir, targetPath: target, kind: "directory" }] },
    ]);

    expect(dokployCalls).toEqual(["sandbox.exec"]);
    expect(await fs.readFile(path.join(target, "one.txt"), "utf8")).toBe("one\n");
    expect(await fs.readFile(path.join(target, "two.txt"), "utf8")).toBe("two\n");
  });

  it("sync in of a small file with a mode is one Dokploy call", async () => {
    const source = path.join(tmp, "small.txt");
    await fs.writeFile(source, "small file\n");
    const target = path.join(sandboxRoot, "files", "small.txt");

    await performSyncIn(realContext(), [
      { operationId: "op-file", files: [{ sourcePath: source, targetPath: target, kind: "file", mode: 0o640 }] },
    ]);

    expect(dokployCalls).toEqual(["sandbox.exec"]);
    expect(await fs.readFile(target, "utf8")).toBe("small file\n");
    expect((await fs.stat(target)).mode & 0o7777).toBe(0o640);
  });

  it("sync in of a directory above the inline cap uploads the archive", async () => {
    const hostDir = path.join(tmp, "large-dir");
    await fs.mkdir(hostDir, { recursive: true });
    const big = randomBytes(64 * 1024);
    await fs.writeFile(path.join(hostDir, "big.bin"), big);
    const target = path.join(sandboxRoot, "large-target");

    await performSyncIn(realContext(), [
      { operationId: "op-large", files: [{ sourcePath: hostDir, targetPath: target, kind: "directory" }] },
    ]);

    expect(dokployCalls.filter((procedure) => procedure === "sandbox.writeFile")).toHaveLength(1);
    expect(dokployCalls).toHaveLength(4);
    expect(await fs.readFile(path.join(target, "big.bin"))).toEqual(big);
  });

  it("sync in into the workdir keeps the staging directory", async () => {
    const hostWorkspace = path.join(tmp, "host-workspace");
    await fs.mkdir(hostWorkspace, { recursive: true });
    await fs.writeFile(path.join(hostWorkspace, "a.txt"), "alpha\n");
    const workdir = path.join(sandboxRoot, "home");
    await fs.mkdir(workdir, { recursive: true });
    await fs.writeFile(path.join(workdir, "stale.txt"), "left over");

    await performSyncIn(realContext(), [
      { operationId: "op-1", files: [{ sourcePath: hostWorkspace, targetPath: workdir, kind: "directory" }] },
    ]);

    expect(await fs.readFile(path.join(workdir, "a.txt"), "utf8")).toBe("alpha\n");
    await expect(fs.stat(path.join(workdir, "stale.txt"))).rejects.toThrow();
    expect((await fs.stat(path.join(workdir, ".paperclip"))).isDirectory()).toBe(true);
  });

  it("never runs more than 4 transfers at once", async () => {
    let inFlight = 0;
    let peak = 0;
    const slowFetch = (async (input: string | URL | Request) => {
      const procedure = new URL(String(input)).pathname.replace(/^.*\/api\//, "");
      if (procedure === "sandbox.writeFile") {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
      }
      return json({ success: true });
    }) as typeof fetch;
    const client = createDokployClient({
      config: { dokployUrl: "https://dokploy.test", apiKey: KEY, workdir: "/home/user" },
      fetch: slowFetch,
    });
    const files = [];
    for (let index = 0; index < 12; index += 1) {
      const source = path.join(tmp, `f${index}.txt`);
      await fs.writeFile(source, `file ${index}`);
      files.push({ sourcePath: source, targetPath: `/workspace/f${index}.txt`, kind: "file" as const });
    }

    const result = await performSyncIn(realContext({ bridge: client }), [{ operationId: "op", files }]);

    expect(result.operations[0]).toMatchObject({ filesTransferred: 12 });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("sync out downloads a file with the requested mode", async () => {
    const remote = path.join(sandboxRoot, "remote.bin");
    await fs.writeFile(remote, Buffer.from([0, 1, 2, 0, 255]));
    const target = path.join(tmp, "out", "bundle.bin");

    const result = await performSyncOut(realContext(), [
      { operationId: "op-1", files: [{ sourcePath: remote, targetPath: target, kind: "file", mode: 0o600 }] },
    ]);

    expect(result.operations[0]).toEqual({ operationId: "op-1", filesTransferred: 1, bytesTransferred: 5 });
    expect(await fs.readFile(target)).toEqual(Buffer.from([0, 1, 2, 0, 255]));
    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
  });

  it("sync out archives a sandbox directory and extracts it on the host", async () => {
    const remoteDir = path.join(sandboxRoot, "remote-dir");
    await fs.mkdir(path.join(remoteDir, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(remoteDir, "keep.txt"), "kept");
    await fs.writeFile(path.join(remoteDir, "node_modules", "skip.txt"), "skipped");
    const target = path.join(tmp, "host-out");

    await performSyncOut(realContext(), [
      {
        operationId: "op-1",
        files: [{ sourcePath: remoteDir, targetPath: target, kind: "directory", exclude: ["node_modules"] }],
      },
    ]);

    expect(await fs.readFile(path.join(target, "keep.txt"), "utf8")).toBe("kept");
    await expect(fs.stat(path.join(target, "node_modules"))).rejects.toThrow();
    expect(await fs.readdir(path.join(sandboxRoot, "home", ".paperclip"))).toEqual([]);
  });

  it("uploads a host file, applies its mode, then runs post-upload commands in order", async () => {
    const source = path.join(tmp, "workspace.tar");
    await fs.writeFile(source, Buffer.from([1, 2, 3, 0]));
    const uploadFile = vi.fn().mockResolvedValue(undefined);
    const exec = vi.fn().mockResolvedValue(okExec());

    const result = await performSyncIn(mockContext({ uploadFile, exec }), [
      {
        operationId: "op-in",
        files: [{ sourcePath: source, targetPath: "/workspace/.paperclip-runtime/workspace.tar", kind: "file", mode: 0o600 }],
        postUploadCommands: [
          { command: "tar -xf /workspace/.paperclip-runtime/workspace.tar" },
          { command: "rm -f /workspace/.paperclip-runtime/workspace.tar", cwd: "/workspace/.paperclip-runtime", timeoutMs: 5_000 },
        ],
      },
    ]);

    expect(result.operations[0]).toEqual({ operationId: "op-in", filesTransferred: 1, bytesTransferred: 4 });
    expect(uploadFile).not.toHaveBeenCalled();
    const commands = exec.mock.calls.map((call) => (call[1] as { cmd: string }).cmd);
    expect(commands).toEqual([
      "mkdir -p '/workspace/.paperclip-runtime' && printf %s 'AQIDAA==' | base64 -d > '/workspace/.paperclip-runtime/workspace.tar' && chmod 600 '/workspace/.paperclip-runtime/workspace.tar'",
      "tar -xf /workspace/.paperclip-runtime/workspace.tar",
      "rm -f /workspace/.paperclip-runtime/workspace.tar",
    ]);
    expect(exec.mock.calls[2]?.[1]).toMatchObject({ cwd: "/workspace/.paperclip-runtime", timeoutMs: 5_000 });
  });

  it("stops at the first failing post-upload command", async () => {
    const source = path.join(tmp, "f");
    await fs.writeFile(source, "x");
    const exec = vi
      .fn()
      .mockResolvedValueOnce({ ...okExec(), exitCode: 2, stderr: "tar: broken" })
      .mockResolvedValue(okExec());

    await expect(
      performSyncIn(mockContext({ exec }), [
        {
          operationId: "op",
          files: [{ sourcePath: source, targetPath: "/tmp/f", kind: "file" }],
          postUploadCommands: [{ command: "false-one" }, { command: "never-runs" }],
        },
      ]),
    ).rejects.toThrow(/post-upload command failed \(exit 2\): tar: broken/);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("retries a transient download failure but not a missing file", async () => {
    let calls = 0;
    const downloadFile = vi.fn(async (_id: string, _path: string, sink: (chunk: Uint8Array) => Promise<void>) => {
      calls += 1;
      if (calls === 1) throw new DokployApiError("overloaded", { status: 503, procedure: "sandbox.readFile" });
      await sink(new Uint8Array([9, 9]));
      return 2;
    });
    const target = path.join(tmp, "retry.bin");

    await performSyncOut(mockContext({ downloadFile }), [
      { operationId: "op", files: [{ sourcePath: "/tmp/x", targetPath: target, kind: "file" }] },
    ]);
    expect(downloadFile).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(target)).toEqual(Buffer.from([9, 9]));

    const missing = vi.fn().mockRejectedValue(new DokployApiError("not found", { status: 404, procedure: "sandbox.readFile" }));
    await expect(
      performSyncOut(mockContext({ downloadFile: missing }), [
        { operationId: "op", files: [{ sourcePath: "/tmp/x", targetPath: path.join(tmp, "x"), kind: "file" }] },
      ]),
    ).rejects.toThrow("not found");
    expect(missing).toHaveBeenCalledTimes(1);
  });

  it("rejects sandbox paths that are not confined absolute paths", async () => {
    await expect(
      performSyncOut(mockContext({}), [
        { operationId: "op", files: [{ sourcePath: "/workspace/../etc/passwd", targetPath: path.join(tmp, "p"), kind: "file" }] },
      ]),
    ).rejects.toThrow(/not a confined absolute sandbox path/);
    await expect(
      performSyncIn(mockContext({}), [
        { operationId: "op", files: [{ sourcePath: path.join(tmp, "p"), targetPath: "relative/path", kind: "file" }] },
      ]),
    ).rejects.toThrow(/not a confined absolute sandbox path/);
  });

  it("builds quoted remote archive commands", () => {
    expect(buildRemoteTarCommand({ sourceDir: "/w/it's", archivePath: "/s/a.tar", exclude: ["node_modules"] })).toBe(
      [
        `cd '/w/it'"'"'s'`,
        `find . -mindepth 1 -maxdepth 1 -print0 > '/s/a.tar.entries'`,
        `tar -c --no-xattrs -f '/s/a.tar' --exclude '._*' --exclude 'node_modules' --null -T '/s/a.tar.entries'`,
        `rm -f -- '/s/a.tar.entries'`,
      ].join(" && "),
    );
    expect(buildRemoteExtractCommand({ archivePath: "/s/a.tar", targetDir: "/w" })).toBe(
      `rm -rf '/w' && mkdir -p '/w' && tar -xf '/s/a.tar' -C '/w' && rm -f '/s/a.tar'`,
    );
  });
});
