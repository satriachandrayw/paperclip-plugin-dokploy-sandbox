import { randomUUID } from "node:crypto";
import path from "node:path";
import { definePlugin } from "@paperclipai/plugin-sdk";
import type {
  PluginLogger,
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentLease,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentSyncInParams,
  PluginEnvironmentSyncOutParams,
  PluginEnvironmentSyncResult,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
} from "@paperclipai/plugin-sdk";
import { DokployApiError, createDokployClient, shellQuote, type DokployClient } from "./dokploy-client.js";
import { performSyncIn, performSyncOut, type FileSyncContext } from "./file-sync.js";
import { parseDokployDriverConfig, validateDokployDriverConfig } from "./config.js";
import type { DokployDriverConfig } from "./types.js";

const SANDBOX_EXEC_CHANNEL_ENV = "PAPERCLIP_SANDBOX_EXEC_CHANNEL";
const SANDBOX_EXEC_CHANNEL_BRIDGE = "bridge";
const DOKPLOY_EXEC_STDOUT_PREFIX = "[dokploy exec stdout]";
const DOKPLOY_EXEC_STDERR_PREFIX = "[dokploy exec stderr]";
const MAX_SANDBOX_NAME_LENGTH = 63;
const TIMED_OUT_EXIT_CODE = 124;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isLostLeaseError(error: unknown): boolean {
  return error instanceof DokployApiError && (error.status === 404 || error.status === 409);
}

function clientFor(rawConfig: Record<string, unknown>) {
  const config = parseDokployDriverConfig(rawConfig);
  return { config, client: createDokployClient({ config }) };
}

function stagingDirFor(config: DokployDriverConfig): string {
  return path.posix.join(config.workdir, ".paperclip");
}

function leaseFor(sandboxId: string, remoteCwd: string, extra: Record<string, unknown> = {}): PluginEnvironmentLease {
  return {
    providerLeaseId: sandboxId,
    metadata: {
      provider: "dokploy",
      remoteCwd,
      // This plugin implements native sync-in/sync-out, so Paperclip need not fall back to commands.
      fileTransfer: true,
      ...extra,
    },
  };
}

function expiredLease(): PluginEnvironmentLease {
  return { providerLeaseId: null, metadata: { provider: "dokploy", expired: true } };
}

function lostLeaseExecuteResult(error: DokployApiError): PluginEnvironmentExecuteResult {
  return {
    exitCode: 1,
    timedOut: false,
    signal: null,
    stdout: "",
    stderr:
      error.message.trim().length > 0
        ? `${error.message}\n`
        : "Dokploy sandbox lease is no longer available.\n",
  };
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function wrapWorkspacePreparationError(remoteCwd: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`Failed to prepare Dokploy sandbox workspace at ${remoteCwd}: ${message}`);
}

function resolveRemoteCwd(config: DokployDriverConfig, params: PluginEnvironmentRealizeWorkspaceParams): string {
  const leaseRemoteCwd = readNonEmptyString(params.lease.metadata?.remoteCwd);
  return leaseRemoteCwd ?? params.workspace.remotePath ?? params.workspace.localPath ?? config.workdir;
}

function sanitizeExecuteEnv(env: Record<string, string> | undefined) {
  if (!env || !(SANDBOX_EXEC_CHANNEL_ENV in env)) return env;
  const nextEnv = { ...env };
  delete nextEnv[SANDBOX_EXEC_CHANNEL_ENV];
  return nextEnv;
}

function logDokployExecChunk(logger: PluginLogger | null, stream: "stdout" | "stderr", chunk: string) {
  if (!logger || chunk.length === 0) return;
  const lines = chunk
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim().length > 0);
  for (const line of lines) {
    if (stream === "stderr") {
      logger.warn(`${DOKPLOY_EXEC_STDERR_PREFIX} ${line}`);
    } else {
      logger.info(`${DOKPLOY_EXEC_STDOUT_PREFIX} ${line}`);
    }
  }
}

function fileSyncContextFor(
  params: PluginEnvironmentSyncInParams | PluginEnvironmentSyncOutParams,
): FileSyncContext {
  const providerLeaseId = params.lease.providerLeaseId;
  if (!providerLeaseId) {
    throw new Error("Dokploy sandbox file sync requires a provider lease ID.");
  }
  const { config, client } = clientFor(params.config);
  return {
    bridge: client,
    providerLeaseId,
    commandCwd: "/",
    timeoutMs: config.timeoutMs,
    stagingDir: stagingDirFor(config),
  };
}

const preparedStagingDirs = new Set<string>();

/** Creates `<workdir>/.paperclip` as the sandbox user once per sandbox, so later files are writable by it. */
async function ensureStagingDir(client: DokployClient, sandboxId: string, stagingDir: string): Promise<void> {
  const key = `${sandboxId}:${stagingDir}`;
  if (preparedStagingDirs.has(key)) return;
  await client.runChecked(sandboxId, `mkdir -p ${shellQuote(stagingDir)}`, "staging directory setup");
  preparedStagingDirs.add(key);
}

/**
 * Wraps a command so stdout and stderr still reach the live stream but are also copied
 * byte for byte into files, which are read back for the result. Streamed text goes through
 * JSON and can be lossy; the files cannot.
 */
function buildWrappedCommand(input: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string> | undefined;
  stdinPath: string | null;
  files: { stdout: string; stderr: string; rc: string; pid: string };
}): string {
  const lines: string[] = [`echo $$ > ${shellQuote(input.files.pid)}`];
  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (!ENV_NAME_PATTERN.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    lines.push(`export ${key}=${shellQuote(value)}`);
  }
  const invocation = [input.command, ...input.args].map(shellQuote).join(" ");
  const redirect = input.stdinPath ? ` < ${shellQuote(input.stdinPath)}` : "";
  lines.push(
    `{ { cd ${shellQuote(input.cwd)} && ${invocation}${redirect}; echo $? > ${shellQuote(input.files.rc)}; } 2>&1 1>&3 3>&- | tee ${shellQuote(input.files.stderr)} >&2; } 3>&1 | tee ${shellQuote(input.files.stdout)}`,
  );
  lines.push(`rc=$(cat ${shellQuote(input.files.rc)} 2>/dev/null)`, `exit "\${rc:-1}"`);
  return lines.join("\n");
}

let pluginLogger: PluginLogger | null = null;

const plugin = definePlugin({
  async setup(ctx) {
    pluginLogger = ctx.logger;
    ctx.logger.info("Dokploy sandbox provider plugin ready");
  },

  async onHealth() {
    return { status: "ok", message: "Dokploy sandbox provider plugin healthy" };
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const config = parseDokployDriverConfig(params.config);
    const errors = validateDokployDriverConfig(config);
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    return {
      ok: true,
      normalizedConfig: { ...config },
    };
  },

  async onEnvironmentProbe(
    params: PluginEnvironmentProbeParams,
  ): Promise<PluginEnvironmentProbeResult> {
    const { config, client } = clientFor(params.config);
    let step = "create sandbox";
    let sandboxId: string | null = null;
    let nodeVersion: string | null = null;
    let failure: unknown = null;
    try {
      const created = await client.createSandbox({
        image: config.image,
        name: `pc-probe-${randomUUID().slice(0, 8)}`,
        cpu: config.cpu,
        memoryMb: config.memoryMb,
        timeoutMs: config.inactivityTimeoutMs,
        maxLifetimeMs: config.maxLifetimeMs,
        networkMode: config.networkMode,
        runtime: config.runtime,
        workdir: config.workdir,
        serverId: config.serverId,
      });
      sandboxId = created.sandboxId;
      step = "run node --version";
      const result = await client.exec(sandboxId, { cmd: "node --version", timeoutMs: 60_000 });
      if (result.timedOut || result.exitCode !== 0) {
        const detail = `${result.stderr}${result.stdout}`.trim().slice(-500);
        throw new Error(`node --version exited with ${result.exitCode}${detail ? `: ${detail}` : ""}`);
      }
      nodeVersion = result.stdout.trim();
    } catch (error) {
      failure = error;
    }
    let cleanupError: unknown = null;
    if (sandboxId) {
      try {
        await client.removeSandbox(sandboxId);
      } catch (error) {
        cleanupError = error;
      }
    }
    if (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      return {
        ok: false,
        summary: `Dokploy sandbox probe failed at step "${step}".`,
        metadata: { provider: "dokploy", step, error: message },
      };
    }
    if (cleanupError) {
      const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      return {
        ok: false,
        summary: 'Dokploy sandbox probe failed at step "remove sandbox".',
        metadata: { provider: "dokploy", step: "remove sandbox", error: message, nodeVersion },
      };
    }
    return {
      ok: true,
      summary: `Dokploy sandbox probe succeeded (node ${nodeVersion}).`,
      metadata: { provider: "dokploy", nodeVersion },
    };
  },

  async onEnvironmentAcquireLease(
    params: PluginEnvironmentAcquireLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const { config, client } = clientFor(params.config);
    const created = await client.createSandbox({
      image: config.image,
      name: `pc-${params.runId}`.slice(0, MAX_SANDBOX_NAME_LENGTH),
      cpu: config.cpu,
      memoryMb: config.memoryMb,
      timeoutMs: config.inactivityTimeoutMs,
      maxLifetimeMs: config.maxLifetimeMs,
      networkMode: config.networkMode,
      runtime: config.runtime,
      workdir: config.workdir,
      serverId: config.serverId,
    });
    return leaseFor(created.sandboxId, params.requestedCwd?.trim() || config.workdir);
  },

  async onEnvironmentResumeLease(
    params: PluginEnvironmentResumeLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const { config, client } = clientFor(params.config);
    try {
      const info = await client.getSandbox(params.providerLeaseId);
      if (info.status !== "running") return expiredLease();
      return leaseFor(
        params.providerLeaseId,
        readNonEmptyString(params.leaseMetadata?.remoteCwd) ?? config.workdir,
        { resumedLease: true },
      );
    } catch (error) {
      if (isLostLeaseError(error)) return expiredLease();
      throw error;
    }
  },

  async onEnvironmentReleaseLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const { client } = clientFor(params.config);
    // A failed remove throws: no receipt may claim a sandbox is gone when it might not be.
    await client.removeSandbox(params.providerLeaseId);
    return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
  },

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const { client } = clientFor(params.config);
    await client.removeSandbox(params.providerLeaseId);
    return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
  },

  async onEnvironmentStopLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt> {
    if (!params.providerLeaseId) {
      throw new Error("Cannot stop a Dokploy sandbox lease without a providerLeaseId.");
    }
    const { client } = clientFor(params.config);
    // v0 keeps no workspace after a stop: the sandbox is killed and its record kept, nothing is backed up.
    await client.killSandbox(params.providerLeaseId);
    return { providerLeaseId: params.providerLeaseId, state: "stopped" };
  },

  async onEnvironmentRealizeWorkspace(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
    const { config, client } = clientFor(params.config);
    const remoteCwd = resolveRemoteCwd(config, params);

    if (params.lease.providerLeaseId) {
      try {
        await client.runChecked(
          params.lease.providerLeaseId,
          `mkdir -p ${shellQuote(remoteCwd)}`,
          "workspace directory setup",
        );
        await ensureStagingDir(client, params.lease.providerLeaseId, stagingDirFor(config));
      } catch (error) {
        throw wrapWorkspacePreparationError(remoteCwd, error);
      }
    }

    return {
      cwd: remoteCwd,
      metadata: {
        provider: "dokploy",
        remoteCwd,
      },
    };
  },

  async onEnvironmentSyncIn(
    params: PluginEnvironmentSyncInParams,
  ): Promise<PluginEnvironmentSyncResult> {
    return await performSyncIn(fileSyncContextFor(params), params.operations);
  },

  async onEnvironmentSyncOut(
    params: PluginEnvironmentSyncOutParams,
  ): Promise<PluginEnvironmentSyncResult> {
    return await performSyncOut(fileSyncContextFor(params), params.operations);
  },

  async onEnvironmentExecute(
    params: PluginEnvironmentExecuteParams,
  ): Promise<PluginEnvironmentExecuteResult> {
    const sandboxId = params.lease.providerLeaseId;
    if (!sandboxId) {
      return {
        exitCode: 1,
        timedOut: false,
        signal: null,
        stdout: "",
        stderr: "No provider lease ID available for execution.\n",
      };
    }

    const { config, client } = clientFor(params.config);
    const stagingDir = stagingDirFor(config);
    const token = randomUUID();
    const files = {
      stdout: path.posix.join(stagingDir, `out-${token}.stdout`),
      stderr: path.posix.join(stagingDir, `out-${token}.stderr`),
      rc: path.posix.join(stagingDir, `out-${token}.rc`),
      pid: path.posix.join(stagingDir, `out-${token}.pid`),
    };
    const stdinPath = typeof params.stdin === "string" ? path.posix.join(stagingDir, `stdin-${token}`) : null;
    const timeoutMs = params.timeoutMs ?? config.timeoutMs;
    // Bridge-channel commands carry machine-consumed output, so they are never forwarded to the log.
    const isBridgeChannel = params.env?.[SANDBOX_EXEC_CHANNEL_ENV] === SANDBOX_EXEC_CHANNEL_BRIDGE;
    const logger = pluginLogger;

    try {
      // Keep a long run from hitting the idle timeout; a failure here is not fatal.
      await client.setTimeout(sandboxId, config.inactivityTimeoutMs).catch(() => undefined);
      await ensureStagingDir(client, sandboxId, stagingDir);
      if (stdinPath !== null) {
        await client.writeFile(sandboxId, stdinPath, Buffer.from(params.stdin as string, "utf8"));
      }

      const cmd = buildWrappedCommand({
        command: params.command,
        args: params.args ?? [],
        cwd: params.cwd ?? config.workdir,
        env: sanitizeExecuteEnv(params.env),
        stdinPath,
        files,
      });
      const streamed = await client.execStream(sandboxId, {
        cmd,
        timeoutMs,
        onOutput:
          logger && !isBridgeChannel
            ? (stream, chunk) => logDokployExecChunk(logger, stream, chunk)
            : undefined,
      });

      if (streamed.timedOut) {
        // Dokploy kills the tree on its own timeout; this also covers a command that outlived it.
        const pid = shellQuote(files.pid);
        await client
          .exec(sandboxId, {
            cmd: `p=$(cat ${pid} 2>/dev/null); if [ -n "$p" ]; then kill -KILL -- -"$p" 2>/dev/null; pkill -KILL -P "$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null; fi; true`,
          })
          .catch(() => undefined);
      }

      const [stdout, stderr] = await Promise.all([
        client.readBytes(sandboxId, files.stdout, streamed.streamedStdoutBytes),
        client.readBytes(sandboxId, files.stderr, streamed.streamedStderrBytes),
      ]);
      return {
        exitCode: streamed.timedOut ? TIMED_OUT_EXIT_CODE : streamed.exitCode,
        timedOut: streamed.timedOut,
        signal: null,
        stdout: Buffer.from(stdout).toString("utf8"),
        stderr: Buffer.from(stderr).toString("utf8"),
      };
    } catch (error) {
      if (error instanceof DokployApiError && isLostLeaseError(error)) {
        return lostLeaseExecuteResult(error);
      }
      throw error;
    } finally {
      const doomed = [files.stdout, files.stderr, files.rc, files.pid, ...(stdinPath ? [stdinPath] : [])];
      await client.exec(sandboxId, { cmd: `rm -f -- ${doomed.map(shellQuote).join(" ")}` }).catch(() => undefined);
    }
  },
});

export default plugin;
