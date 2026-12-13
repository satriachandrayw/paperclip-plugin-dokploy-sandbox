import { randomUUID } from "node:crypto";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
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
  return config.stagingDir;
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

/** Creates the staging directory as the sandbox user once per sandbox, so later files are writable by it. */
async function ensureStagingDir(client: DokployClient, sandboxId: string, stagingDir: string): Promise<void> {
  const key = `${sandboxId}:${stagingDir}`;
  if (preparedStagingDirs.has(key)) return;
  await client.runChecked(sandboxId, `mkdir -p ${shellQuote(stagingDir)}`, "staging directory setup");
  preparedStagingDirs.add(key);
}

const POLL_EXEC_TIMEOUT_MS = 60_000;
const POLL_MAX_BYTES_PER_STREAM = 256 * 1024;
const MAX_CONSECUTIVE_POLL_FAILURES = 5;

interface ExecFiles {
  stdout: string;
  stderr: string;
  rc: string;
  rcTmp: string;
  pid: string;
}

/**
 * Builds the script that runs detached in the sandbox. stdout and stderr go straight into
 * files (read back byte for byte at the end), and the exit code is written to the rc file
 * last, atomically, so its presence means the command is done and the output files are complete.
 */
function buildWrappedCommand(input: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string> | undefined;
  stdinPath: string | null;
  files: ExecFiles;
}): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (!ENV_NAME_PATTERN.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    lines.push(`export ${key}=${shellQuote(value)}`);
  }
  const invocation = [input.command, ...input.args].map(shellQuote).join(" ");
  const redirect = input.stdinPath ? ` < ${shellQuote(input.stdinPath)}` : "";
  lines.push(
    `{ cd ${shellQuote(input.cwd)} && ${invocation}${redirect}; } > ${shellQuote(input.files.stdout)} 2> ${shellQuote(input.files.stderr)}`,
    `rc=$?`,
    `echo "$rc" > ${shellQuote(input.files.rcTmp)} && mv -f ${shellQuote(input.files.rcTmp)} ${shellQuote(input.files.rc)}`,
  );
  return lines.join("\n");
}

/** One short exec that starts the wrapped command detached in its own session and prints its pid. */
function buildLaunchCommand(wrapped: string, pidFile: string): string {
  return [
    `setsid nohup sh -c ${shellQuote(wrapped)} </dev/null >/dev/null 2>&1 &`,
    `p=$!`,
    `echo "$p" > ${shellQuote(pidFile)}`,
    `echo "$p"`,
  ].join("\n");
}

/**
 * One short exec that reports whether the command is alive, whether the rc file exists and
 * the bytes appended to stdout/stderr since the given offsets (base64, capped per poll).
 * Liveness is read before the rc file, so a process that finished in between is never
 * mistaken for a crash.
 */
function buildPollCommand(input: {
  files: ExecFiles;
  offsets: { stdout: number; stderr: number };
  withData: boolean;
}): string {
  const lines = [
    `p=$(cat ${shellQuote(input.files.pid)} 2>/dev/null)`,
    `a=0; if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then a=1; fi`,
    `echo "alive=$a"`,
    `if [ -f ${shellQuote(input.files.rc)} ]; then echo "rc=$(cat ${shellQuote(input.files.rc)})"; fi`,
  ];
  for (const stream of ["stdout", "stderr"] as const) {
    const file = shellQuote(input.files[stream]);
    lines.push(`if [ -f ${file} ]; then echo "${stream}_size=$(wc -c < ${file} | tr -d ' ')"; fi`);
    if (input.withData) {
      lines.push(
        `if [ -f ${file} ]; then echo "${stream}_data=$(tail -c +${input.offsets[stream] + 1} ${file} | head -c ${POLL_MAX_BYTES_PER_STREAM} | base64 | tr -d '\\n')"; fi`,
      );
    }
  }
  return lines.join("\n");
}

interface PollState {
  alive: boolean;
  rc: number | null;
  sizes: { stdout: number; stderr: number };
  data: { stdout: Buffer | null; stderr: Buffer | null };
}

function parsePollOutput(output: string): PollState {
  const values = new Map<string, string>();
  for (const line of output.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  const readInt = (key: string): number | null => {
    const raw = values.get(key);
    if (raw === undefined || !/^-?\d+$/.test(raw)) return null;
    return Number.parseInt(raw, 10);
  };
  const readData = (key: string): Buffer | null => {
    const raw = values.get(key);
    return raw === undefined ? null : Buffer.from(raw, "base64");
  };
  return {
    alive: values.get("alive") === "1",
    rc: readInt("rc"),
    sizes: { stdout: readInt("stdout_size") ?? 0, stderr: readInt("stderr_size") ?? 0 },
    data: { stdout: readData("stdout_data"), stderr: readData("stderr_data") },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
        pidsLimit: config.pidsLimit ?? undefined,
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
      pidsLimit: config.pidsLimit ?? undefined,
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
    // v0 keeps no workspace after a stop, so a "stopped" receipt (files kept, lease resumable) would be false.
    // Kill, then remove the sandbox so no empty record stays listed; only a successful remove returns a receipt.
    await client.killSandbox(params.providerLeaseId);
    await client.removeSandbox(params.providerLeaseId);
    return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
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
    const files: ExecFiles = {
      stdout: path.posix.join(stagingDir, `out-${token}.stdout`),
      stderr: path.posix.join(stagingDir, `out-${token}.stderr`),
      rc: path.posix.join(stagingDir, `out-${token}.rc`),
      rcTmp: path.posix.join(stagingDir, `out-${token}.rc.tmp`),
      pid: path.posix.join(stagingDir, `out-${token}.pid`),
    };
    const stdinPath = typeof params.stdin === "string" ? path.posix.join(stagingDir, `stdin-${token}`) : null;
    const timeoutMs = params.timeoutMs ?? config.timeoutMs;
    const pollIntervalMs = Math.max(1, config.pollIntervalMs);
    // Bridge-channel commands carry machine-consumed output, so they are never forwarded to the log.
    const isBridgeChannel = params.env?.[SANDBOX_EXEC_CHANNEL_ENV] === SANDBOX_EXEC_CHANNEL_BRIDGE;
    const logger = isBridgeChannel ? null : pluginLogger;
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const offsets = { stdout: 0, stderr: 0 };

    const poll = async (): Promise<PollState> => {
      const result = await client.exec(sandboxId, {
        cmd: buildPollCommand({ files, offsets, withData: logger !== null }),
        timeoutMs: POLL_EXEC_TIMEOUT_MS,
      });
      if (result.exitCode !== 0) throw new Error(`Dokploy poll command failed (exit ${result.exitCode}).`);
      const state = parsePollOutput(result.stdout);
      for (const stream of ["stdout", "stderr"] as const) {
        const chunk = state.data[stream];
        if (!chunk || chunk.byteLength === 0) continue;
        offsets[stream] += chunk.byteLength;
        logDokployExecChunk(logger, stream, decoders[stream].write(chunk));
      }
      return state;
    };

    try {
      // Keep a long run from hitting the idle timeout; a failure here is not fatal.
      await client.setTimeout(sandboxId, config.inactivityTimeoutMs).catch(() => undefined);
      await ensureStagingDir(client, sandboxId, stagingDir);
      if (stdinPath !== null) {
        await client.writeFile(sandboxId, stdinPath, Buffer.from(params.stdin as string, "utf8"));
      }

      const wrapped = buildWrappedCommand({
        command: params.command,
        args: params.args ?? [],
        cwd: params.cwd ?? config.workdir,
        env: sanitizeExecuteEnv(params.env),
        stdinPath,
        files,
      });
      const startedAt = Date.now();
      const launched = await client.exec(sandboxId, {
        cmd: buildLaunchCommand(wrapped, files.pid),
        timeoutMs: POLL_EXEC_TIMEOUT_MS,
      });
      if (launched.exitCode !== 0 || !/^\d+$/.test(launched.stdout.trim())) {
        const detail = `${launched.stderr}${launched.stdout}`.trim().slice(-500);
        throw new Error(`Failed to start the command in the Dokploy sandbox${detail ? `: ${detail}` : "."}`);
      }

      let state: PollState = { alive: true, rc: null, sizes: { stdout: 0, stderr: 0 }, data: { stdout: null, stderr: null } };
      let timedOut = false;
      let crashed = false;
      let failures = 0;
      for (let first = true; ; first = false) {
        const remaining = timeoutMs - (Date.now() - startedAt);
        await sleep(Math.max(0, Math.min(first ? Math.min(pollIntervalMs, 250) : pollIntervalMs, remaining)));
        try {
          state = await poll();
          failures = 0;
        } catch (error) {
          // A flaky call must not fail a long run; a lost sandbox or repeated failure does.
          const transient = !(error instanceof DokployApiError) || !isLostLeaseError(error);
          failures += 1;
          if (!transient || failures >= MAX_CONSECUTIVE_POLL_FAILURES) throw error;
          if (Date.now() - startedAt >= timeoutMs) {
            timedOut = true;
            break;
          }
          continue;
        }
        if (state.rc !== null) break;
        if (!state.alive) {
          crashed = true;
          break;
        }
        if (Date.now() - startedAt >= timeoutMs) {
          timedOut = true;
          break;
        }
      }

      if (timedOut) {
        const pid = shellQuote(files.pid);
        await client
          .exec(sandboxId, {
            cmd: `p=$(cat ${pid} 2>/dev/null); if [ -n "$p" ]; then kill -KILL -- -"$p" 2>/dev/null; pkill -KILL -P "$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null; fi; true`,
            timeoutMs: POLL_EXEC_TIMEOUT_MS,
          })
          .catch(() => undefined);
      }

      const readStream = async (stream: "stdout" | "stderr"): Promise<string> => {
        try {
          const bytes = await client.readBytes(sandboxId, files[stream], state.sizes[stream]);
          return Buffer.from(bytes).toString("utf8");
        } catch (error) {
          if (crashed) return "";
          throw error;
        }
      };
      const [stdout, stderr] = await Promise.all([readStream("stdout"), readStream("stderr")]);
      if (crashed) {
        return {
          exitCode: 1,
          timedOut: false,
          signal: null,
          stdout,
          stderr: `${stderr}The command stopped without reporting an exit code (is setsid installed in the image?).\n`,
        };
      }
      return {
        exitCode: timedOut ? TIMED_OUT_EXIT_CODE : (state.rc ?? 1),
        timedOut,
        signal: null,
        stdout,
        stderr,
      };
    } catch (error) {
      if (error instanceof DokployApiError && isLostLeaseError(error)) {
        return lostLeaseExecuteResult(error);
      }
      throw error;
    } finally {
      const doomed = [files.stdout, files.stderr, files.rc, files.rcTmp, files.pid, ...(stdinPath ? [stdinPath] : [])];
      await client.exec(sandboxId, { cmd: `rm -f -- ${doomed.map(shellQuote).join(" ")}` }).catch(() => undefined);
    }
  },
});

export default plugin;
