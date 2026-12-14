import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  PluginPostUploadCommand,
  PluginSyncFileMapping,
  PluginSyncOperation,
  PluginEnvironmentSyncResult,
} from "@paperclipai/plugin-sdk";
import {
  DokployApiError,
  MAX_CONCURRENT_TRANSFERS,
  TRANSFER_PART_BYTES,
  runPool,
  shellQuote,
} from "./dokploy-client.js";
import type { ByteSource, DokployExecRequest, DokployExecResult } from "./types.js";

const execFileAsync = promisify(execFile);

export { shellQuote };
export const UPLOAD_PART_BYTES = TRANSFER_PART_BYTES;
export const TRANSFER_ATTEMPTS = 3;
export const TRANSFER_BACKOFF_MS = [1_000, 3_000] as const;
/** Largest base64 payload sent inside a single exec command instead of writeFile parts. */
export const INLINE_SYNC_MAX_ENCODED_BYTES = 48 * 1024;

export interface FileSyncBridge {
  exec(sandboxId: string, request: DokployExecRequest): Promise<DokployExecResult>;
  uploadFile(sandboxId: string, remotePath: string, source: ByteSource): Promise<void>;
  downloadFile(
    sandboxId: string,
    remotePath: string,
    sink: (chunk: Uint8Array) => Promise<void>,
  ): Promise<number>;
}

export interface FileSyncContext {
  bridge: FileSyncBridge;
  providerLeaseId: string;
  commandCwd: string;
  timeoutMs: number;
  /** Absolute sandbox directory for archives; must be writable by the sandbox user. */
  stagingDir: string;
  sleep?: (ms: number) => Promise<void>;
}

function assertSandboxPath(value: string, label: string): string {
  if (!path.posix.isAbsolute(value) || value.includes("\0") || value.split("/").includes("..")) {
    throw new Error(`Dokploy sync ${label} is not a confined absolute sandbox path: ${value}`);
  }
  return path.posix.normalize(value);
}

function assertHostPath(value: string, label: string): string {
  if (!path.isAbsolute(value) || value.includes("\0")) {
    throw new Error(`Dokploy sync ${label} is not an absolute host path: ${value}`);
  }
  return path.normalize(value);
}

function isTransientTransferError(error: unknown): boolean {
  if (error instanceof DokployApiError) {
    return error.status === 0 || error.status === 429 || error.status >= 500;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /timed out|fetch failed|network|socket|ECONNRESET|overloaded|terminated/i.test(message);
}

async function withTransferRetry<T>(context: FileSyncContext, work: () => Promise<T>): Promise<T> {
  const sleep = context.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= TRANSFER_ATTEMPTS; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      if (attempt === TRANSFER_ATTEMPTS || !isTransientTransferError(error)) throw error;
      await sleep(TRANSFER_BACKOFF_MS[Math.min(attempt - 1, TRANSFER_BACKOFF_MS.length - 1)]!);
    }
  }
  throw lastError;
}

async function runSandboxCommand(
  context: FileSyncContext,
  script: string,
  options: { cwd?: string; timeoutMs?: number; label: string },
): Promise<void> {
  const result = await context.bridge.exec(context.providerLeaseId, {
    cmd: script,
    cwd: options.cwd ?? context.commandCwd,
    timeoutMs: options.timeoutMs ?? context.timeoutMs,
  });
  if (result.timedOut) {
    throw new Error(`Dokploy sync ${options.label} timed out.`);
  }
  if (result.exitCode !== 0) {
    const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim().slice(-2_000);
    throw new Error(`Dokploy sync ${options.label} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
  }
}

async function runRepeatableSandboxCommand(
  context: FileSyncContext,
  script: string,
  options: { cwd?: string; timeoutMs?: number; label: string },
): Promise<void> {
  await withTransferRetry(context, () => runSandboxCommand(context, script, options));
}

async function writeFully(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (bytesWritten <= 0) throw new Error("Dokploy sync could not write the downloaded bytes to the host.");
    offset += bytesWritten;
  }
}

async function bestEffortRemove(context: FileSyncContext, remotePaths: string[]): Promise<void> {
  if (remotePaths.length === 0) return;
  await runSandboxCommand(context, `rm -f -- ${remotePaths.map(shellQuote).join(" ")}`, { label: "cleanup" }).catch(
    () => undefined,
  );
}

async function withHostTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-dokploy-sync-"));
  try {
    return await work(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** First path segment of the staging dir when it lives inside `dir`, else null. */
function stagingSegmentInside(context: FileSyncContext, dir: string): string | null {
  const relative = path.posix.relative(dir, context.stagingDir);
  if (relative === "" || relative.startsWith("..") || path.posix.isAbsolute(relative)) return null;
  return relative.split("/")[0] ?? null;
}

async function downloadToHostFile(
  context: FileSyncContext,
  remotePath: string,
  hostPath: string,
  mode: number | undefined,
): Promise<number> {
  const staging = `${hostPath}.paperclip-download.${randomUUID()}`;
  try {
    const bytes = await withTransferRetry(context, async () => {
      const handle = await fs.open(staging, "w", 0o600);
      try {
        return await context.bridge.downloadFile(context.providerLeaseId, remotePath, (chunk) =>
          writeFully(handle, chunk),
        );
      } finally {
        await handle.close();
      }
    });
    if (mode != null) await fs.chmod(staging, mode & 0o7777);
    await fs.rename(staging, hostPath);
    return bytes;
  } finally {
    await fs.rm(staging, { force: true }).catch(() => undefined);
  }
}

async function hashHostFile(hostPath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(hostPath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function uploadHostFile(context: FileSyncContext, hostPath: string, remotePath: string): Promise<number> {
  const stat = await fs.stat(hostPath);
  if (!stat.isFile()) throw new Error(`Dokploy sync source is not a regular file: ${hostPath}`);
  const total = stat.size;
  const sha256 = await hashHostFile(hostPath);
  const handle = await fs.open(hostPath, "r");
  const source: ByteSource = {
    size: total,
    sha256,
    read: async (offset, length) => {
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
        if (bytesRead === 0) throw new Error(`Dokploy sync source changed while uploading: ${hostPath}`);
        filled += bytesRead;
      }
      return buffer;
    },
  };
  try {
    await withTransferRetry(context, () => context.bridge.uploadFile(context.providerLeaseId, remotePath, source));
    return total;
  } finally {
    await handle.close();
  }
}

function tarExcludeArgs(exclude: string[] | undefined): string[] {
  return ["._*", ...(exclude ?? [])].flatMap((entry) => ["--exclude", entry]);
}

async function createHostTarball(input: {
  localDir: string;
  archivePath: string;
  exclude?: string[];
  followSymlinks?: boolean;
}): Promise<void> {
  const list = `${input.archivePath}.entries`;
  const entries = await fs.readdir(input.localDir);
  await fs.writeFile(list, entries.map((entry) => `${entry}\0`).join(""), { mode: 0o600 });
  try {
    await execFileAsync(
      "tar",
      [
        "-c",
        "--no-xattrs",
        ...(input.followSymlinks ? ["-h"] : []),
        "-f",
        input.archivePath,
        "-C",
        input.localDir,
        ...tarExcludeArgs(input.exclude),
        "--null",
        "-T",
        list,
      ],
      { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: 32 * 1024 * 1024 },
    );
  } finally {
    await fs.rm(list, { force: true }).catch(() => undefined);
  }
}

export function buildRemoteTarCommand(input: {
  sourceDir: string;
  archivePath: string;
  exclude?: string[];
  followSymlinks?: boolean;
  /** Top-level entry of sourceDir to leave out, used when the archive is staged inside sourceDir. */
  skipTopLevel?: string | null;
}): string {
  const list = `${input.archivePath}.entries`;
  const excludes = ["._*", ...(input.exclude ?? [])].map((entry) => `--exclude ${shellQuote(entry)}`).join(" ");
  const skip = input.skipTopLevel ? ` ! -name ${shellQuote(input.skipTopLevel)}` : "";
  return [
    `cd ${shellQuote(input.sourceDir)}`,
    `find . -mindepth 1 -maxdepth 1${skip} -print0 > ${shellQuote(list)}`,
    `tar -c --no-xattrs ${input.followSymlinks ? "-h " : ""}-f ${shellQuote(input.archivePath)} ${excludes} --null -T ${shellQuote(list)}`,
    `rm -f -- ${shellQuote(list)}`,
  ].join(" && ");
}

export function buildRemoteExtractCommand(input: {
  archivePath: string;
  targetDir: string;
  /** Top-level entry of targetDir to keep while clearing it, used when the archive is staged inside targetDir. */
  keepTopLevel?: string | null;
}): string {
  const clear = input.keepTopLevel
    ? `mkdir -p ${shellQuote(input.targetDir)} && find ${shellQuote(input.targetDir)} -mindepth 1 -maxdepth 1 ! -name ${shellQuote(input.keepTopLevel)} -exec rm -rf {} +`
    : `rm -rf ${shellQuote(input.targetDir)}`;
  return [
    clear,
    `mkdir -p ${shellQuote(input.targetDir)}`,
    `tar -xf ${shellQuote(input.archivePath)} -C ${shellQuote(input.targetDir)}`,
    `rm -f ${shellQuote(input.archivePath)}`,
  ].join(" && ");
}

export function buildInlineSyncCommand(input: {
  archivePath: string;
  base64: string;
  targetDir: string;
  keepTopLevel?: string | null;
}): string {
  return (
    `mkdir -p ${shellQuote(path.posix.dirname(input.archivePath))} && ` +
    `printf %s ${shellQuote(input.base64)} | base64 -d > ${shellQuote(input.archivePath)} && ` +
    buildRemoteExtractCommand({
      archivePath: input.archivePath,
      targetDir: input.targetDir,
      keepTopLevel: input.keepTopLevel,
    })
  );
}

async function syncOutMapping(context: FileSyncContext, mapping: PluginSyncFileMapping): Promise<number> {
  const source = assertSandboxPath(mapping.sourcePath, "source");
  const target = assertHostPath(mapping.targetPath, "target");
  if (mapping.kind === "file") {
    await fs.mkdir(path.dirname(target), { recursive: true });
    return await downloadToHostFile(context, source, target, mapping.mode);
  }
  const remoteArchive = path.posix.join(context.stagingDir, `sync-out-${randomUUID()}.tar`);
  try {
    await runRepeatableSandboxCommand(
      context,
      `mkdir -p ${shellQuote(context.stagingDir)} && ${buildRemoteTarCommand({
        sourceDir: source,
        archivePath: remoteArchive,
        exclude: mapping.exclude,
        followSymlinks: mapping.followSymlinks,
        skipTopLevel: stagingSegmentInside(context, source),
      })}`,
      { label: "archive" },
    );
    return await withHostTempDir(async (dir) => {
      const localArchive = path.join(dir, "sync-out.tar");
      const bytes = await downloadToHostFile(context, remoteArchive, localArchive, undefined);
      await fs.mkdir(target, { recursive: true });
      await execFileAsync("tar", ["-xf", localArchive, "-C", target], { maxBuffer: 32 * 1024 * 1024 });
      if (mapping.mode != null) await fs.chmod(target, mapping.mode & 0o7777);
      return bytes;
    });
  } finally {
    await bestEffortRemove(context, [remoteArchive, `${remoteArchive}.entries`]);
  }
}

async function syncInMapping(context: FileSyncContext, mapping: PluginSyncFileMapping): Promise<number> {
  const source = assertHostPath(mapping.sourcePath, "source");
  const target = assertSandboxPath(mapping.targetPath, "target");
  if (mapping.kind === "file") {
    if (mapping.mode != null) {
      const data = await fs.readFile(source);
      const encoded = data.toString("base64");
      if (encoded.length <= INLINE_SYNC_MAX_ENCODED_BYTES) {
        await runRepeatableSandboxCommand(
          context,
          `mkdir -p ${shellQuote(path.posix.dirname(target))} && printf %s ${shellQuote(encoded)} | base64 -d > ${shellQuote(target)} && chmod ${(mapping.mode & 0o7777).toString(8)} ${shellQuote(target)}`,
          { label: "inline sync" },
        );
        return data.byteLength;
      }
    }
    const bytes = await uploadHostFile(context, source, target);
    if (mapping.mode != null) {
      await runSandboxCommand(context, `chmod ${(mapping.mode & 0o7777).toString(8)} ${shellQuote(target)}`, {
        label: "chmod",
      });
    }
    return bytes;
  }
  return await withHostTempDir(async (dir) => {
    const localArchive = path.join(dir, "sync-in.tar");
    await createHostTarball({
      localDir: source,
      archivePath: localArchive,
      exclude: mapping.exclude,
      followSymlinks: mapping.followSymlinks,
    });
    const remoteArchive = path.posix.join(context.stagingDir, `sync-in-${randomUUID()}.tar`);
    const archive = await fs.readFile(localArchive);
    const encoded = archive.toString("base64");
    if (encoded.length <= INLINE_SYNC_MAX_ENCODED_BYTES) {
      await runRepeatableSandboxCommand(
        context,
        buildInlineSyncCommand({
          archivePath: remoteArchive,
          base64: encoded,
          targetDir: target,
          keepTopLevel: stagingSegmentInside(context, target),
        }),
        { label: "inline sync" },
      );
      return archive.byteLength;
    }
    try {
      // Create the staging dir as the sandbox user so later cleanup is allowed to touch it.
      await runSandboxCommand(context, `mkdir -p ${shellQuote(context.stagingDir)}`, { label: "staging setup" });
      const bytes = await uploadHostFile(context, localArchive, remoteArchive);
      await runSandboxCommand(
        context,
        buildRemoteExtractCommand({
          archivePath: remoteArchive,
          targetDir: target,
          keepTopLevel: stagingSegmentInside(context, target),
        }),
        { label: "extract" },
      );
      return bytes;
    } finally {
      await bestEffortRemove(context, [remoteArchive]);
    }
  });
}

async function runPostUploadCommands(context: FileSyncContext, commands: PluginPostUploadCommand[]): Promise<void> {
  for (const command of commands) {
    if (command.cwd != null) assertSandboxPath(command.cwd, "post-upload cwd");
    await runSandboxCommand(context, command.command, {
      cwd: command.cwd,
      timeoutMs: command.timeoutMs,
      label: "post-upload command",
    });
  }
}

async function transferMappings(
  files: PluginSyncFileMapping[],
  transfer: (mapping: PluginSyncFileMapping) => Promise<number>,
): Promise<number> {
  // Mappings run side by side; the client's own limiter keeps at most 4 calls in flight.
  const sizes: number[] = new Array(files.length).fill(0);
  await runPool(files.length, MAX_CONCURRENT_TRANSFERS, async (index) => {
    sizes[index] = await transfer(files[index]!);
  });
  return sizes.reduce((sum, size) => sum + size, 0);
}

export async function performSyncOut(
  context: FileSyncContext,
  operations: PluginSyncOperation[],
): Promise<PluginEnvironmentSyncResult> {
  const results: PluginEnvironmentSyncResult["operations"] = [];
  for (const operation of operations) {
    const bytesTransferred = await transferMappings(operation.files, (mapping) => syncOutMapping(context, mapping));
    results.push({ operationId: operation.operationId, filesTransferred: operation.files.length, bytesTransferred });
  }
  return { operations: results };
}

export async function performSyncIn(
  context: FileSyncContext,
  operations: PluginSyncOperation[],
): Promise<PluginEnvironmentSyncResult> {
  const results: PluginEnvironmentSyncResult["operations"] = [];
  for (const operation of operations) {
    const bytesTransferred = await transferMappings(operation.files, (mapping) => syncInMapping(context, mapping));
    await runPostUploadCommands(context, operation.postUploadCommands ?? []);
    results.push({ operationId: operation.operationId, filesTransferred: operation.files.length, bytesTransferred });
  }
  return { operations: results };
}
