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
const MAX_SANDBOX_NAME_LENGTH = 63;
const TIMED_OUT_EXIT_CODE = 124;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isLostLeaseError(error: unknown): boolean {
  return error instanceof DokployApiError && (error.status === 404 || error.status === 409);
}

/** Removes a sandbox; one that Dokploy no longer knows (404) is already destroyed. Other errors still throw. */
async function removeOrConfirmGone(client: { removeSandbox(id: string): Promise<void> }, sandboxId: string): Promise<void> {
  try {
    await client.removeSandbox(sandboxId);
  } catch (error) {
    if (error instanceof DokployApiError && error.status === 404) return;
    throw error;
  }
}

function clientFor(rawConfig: Record<string, unknown>) {
  const config = parseDokployDriverConfig(rawConfig);
  return {
    config,
    client: createDokployClient({
      config,
      onCall: (call) =>
        pluginLogger?.debug(
          `[dokploy call] ${call.procedure} ${call.ms}ms req=${call.requestBytes}B res=${call.responseBytes}B ok=${call.ok}`,
        ),
    }),
  };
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

// Logs only the command name, exit code, byte counts and duration; never output, arguments or env.
function logDokployExecSummary(command: string, exitCode: number, stdout: string, stderr: string, ms: number) {
  pluginLogger?.debug(
    `[dokploy exec] ${path.posix.basename(command)} exit=${exitCode} stdout=${Buffer.byteLength(stdout)} bytes stderr=${Buffer.byteLength(stderr)} bytes ms=${ms}`,
  );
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

function stagingKey(sandboxId: string, stagingDir: string): string {
  return `${sandboxId}:${stagingDir}`;
}

const TIMEOUT_REFRESH_INTERVAL_MS = 60_000;
const lastTimeoutRefresh = new Map<string, number>();

/** Keeps a long run from hitting the idle timeout, at most once per minute per sandbox; a failure is not fatal. */
async function refreshInactivityTimeout(client: DokployClient, sandboxId: string, timeoutMs: number): Promise<void> {
  const last = lastTimeoutRefresh.get(sandboxId);
  const now = Date.now();
  if (last !== undefined && now - last >= 0 && now - last < TIMEOUT_REFRESH_INTERVAL_MS) return;
  lastTimeoutRefresh.set(sandboxId, now);
  await client.setTimeout(sandboxId, timeoutMs).catch(() => {
    lastTimeoutRefresh.delete(sandboxId);
  });
}

/** Kills the process group of every detached launch whose pid file is still in the staging dir. */
function killStagedProcessesCommand(stagingDir: string): string {
  const dir = shellQuote(stagingDir);
  return `for f in ${dir}/out-*.pid; do [ -f "$f" ] || continue; p=$(cat "$f" 2>/dev/null); if [ -n "$p" ]; then kill -KILL -- -"$p" 2>/dev/null; pkill -KILL -P "$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null; fi; done; true`;
}

/** Creates the staging directory as the sandbox user once per sandbox, so later files are writable by it. */
async function ensureStagingDir(client: DokployClient, sandboxId: string, stagingDir: string): Promise<void> {
  const key = stagingKey(sandboxId, stagingDir);
  if (preparedStagingDirs.has(key)) return;
  await client.runChecked(sandboxId, `mkdir -p ${shellQuote(stagingDir)}`, "staging directory setup");
  preparedStagingDirs.add(key);
}

const POLL_EXEC_TIMEOUT_MS = 60_000;

/**
 * Ends the lease's running work but keeps the sandbox and its files. Dokploy cannot stop a
 * sandbox, so it stays running idle and its timeout reaps it. A lost lease (404) is destroyed;
 * other errors throw so no receipt claims the work stopped when it might not have.
 */
async function retainSandbox(
  client: DokployClient,
  config: DokployDriverConfig,
  sandboxId: string,
): Promise<PluginEnvironmentTerminationReceipt> {
  try {
    // Stop leftover detached launches so the next run starts clean.
    await client.exec(sandboxId, { cmd: killStagedProcessesCommand(stagingDirFor(config)), timeoutMs: POLL_EXEC_TIMEOUT_MS });
    await client.setTimeout(sandboxId, config.inactivityTimeoutMs);
  } catch (error) {
    if (isLostLeaseError(error)) return { providerLeaseId: sandboxId, state: "destroyed" };
    throw error;
  }
  lastTimeoutRefresh.delete(sandboxId);
  return { providerLeaseId: sandboxId, state: "stopped" };
}
const POLL_MAX_BYTES_PER_STREAM = 256 * 1024;
const MAX_CONSECUTIVE_POLL_FAILURES = 5;
/** How long the launch call waits for a short command to finish before it hands over to polling. */
const FAST_PATH_WAIT_MS = 1500;
/** Largest stdout+stderr the launch call returns itself. */
const FAST_PATH_MAX_BYTES = 256 * 1024;
/** Largest stdin sent inside the launch command instead of through writeFile. */
const INLINE_STDIN_MAX_BYTES = 64 * 1024;
const FAST_PATH_MARKER = "fast=1\n";
const FAST_PATH_SLEEP_MS = 50;
const STAGING_MISSING_PATTERN = /No such file or directory|Directory nonexistent|nonexistent directory/i;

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

/**
 * One exec that (optionally) writes small stdin, starts the wrapped command detached in its own
 * session, then waits up to `fastWaitMs` for the rc file. If the command finished and its output
 * is small, the same call prints it (poll framing, behind a `fast=1` line) and removes its files;
 * otherwise it prints just the pid and the caller polls as usual.
 */
function buildLaunchCommand(input: {
  wrapped: string;
  files: ExecFiles;
  stdin: { path: string; base64: string } | null;
  fastWaitMs: number;
  cleanupPaths: string[];
}): string {
  const { files } = input;
  const iterations = Math.max(0, Math.ceil(input.fastWaitMs / FAST_PATH_SLEEP_MS));
  const lines: string[] = [];
  if (input.stdin) {
    lines.push(`printf %s ${shellQuote(input.stdin.base64)} | base64 -d > ${shellQuote(input.stdin.path)} || exit 1`);
  }
  lines.push(
    `setsid nohup sh -c ${shellQuote(input.wrapped)} </dev/null >/dev/null 2>&1 &`,
    `p=$!`,
    `echo "$p" > ${shellQuote(files.pid)} || exit 1`,
    `i=0`,
    `while [ "$i" -lt ${iterations} ] && [ ! -f ${shellQuote(files.rc)} ]; do sleep 0.05; i=$((i+1)); done`,
    `if [ -f ${shellQuote(files.rc)} ]; then`,
    `so=$(wc -c < ${shellQuote(files.stdout)} | tr -d ' ')`,
    `se=$(wc -c < ${shellQuote(files.stderr)} | tr -d ' ')`,
    `if [ $((\${so:-0} + \${se:-0})) -le ${FAST_PATH_MAX_BYTES} ]; then`,
    `echo "fast=1"`,
    `echo "rc=$(cat ${shellQuote(files.rc)})"`,
    `echo "stdout_data=$(base64 < ${shellQuote(files.stdout)} | tr -d '\\n')"`,
    `echo "stderr_data=$(base64 < ${shellQuote(files.stderr)} | tr -d '\\n')"`,
    `rm -f -- ${input.cleanupPaths.map(shellQuote).join(" ")}`,
    `exit 0`,
    `fi`,
    `fi`,
    `echo "$p"`,
  );
  return lines.join("\n");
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
      await client.setTimeout(params.providerLeaseId, config.inactivityTimeoutMs);
      lastTimeoutRefresh.delete(params.providerLeaseId);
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
    const { config, client } = clientFor(params.config);
    const { resourceDisposition, cancelActiveWork } = params as { resourceDisposition?: unknown; cancelActiveWork?: unknown };
    if (resourceDisposition === "stop_and_retain" || (config.reuseLease === true && !cancelActiveWork)) {
      return retainSandbox(client, config, params.providerLeaseId);
    }
    // A failed remove throws: no receipt may claim a sandbox is gone when it might not be.
    // A 404 is proof it is gone, so it counts as destroyed.
    await removeOrConfirmGone(client, params.providerLeaseId);
    return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
  },

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const { client } = clientFor(params.config);
    await removeOrConfirmGone(client, params.providerLeaseId);
    return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
  },

  async onEnvironmentStopLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt> {
    if (!params.providerLeaseId) {
      throw new Error("Cannot stop a Dokploy sandbox lease without a providerLeaseId.");
    }
    const { config, client } = clientFor(params.config);
    // Dokploy has no sandbox stop/start, so "stop" keeps the sandbox: kill the lease's detached
    // work, leave the container idle, and let its timeout reap it. Paperclip can resume it later.
    return retainSandbox(client, config, params.providerLeaseId);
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
    const stdinBytes = typeof params.stdin === "string" ? Buffer.from(params.stdin, "utf8") : null;
    const inlineStdin = stdinPath !== null && stdinBytes !== null && stdinBytes.byteLength <= INLINE_STDIN_MAX_BYTES;
    const timeoutMs = params.timeoutMs ?? config.timeoutMs;
    const pollIntervalMs = Math.max(1, config.pollIntervalMs);
    const offsets = { stdout: 0, stderr: 0 };

    const poll = async (): Promise<PollState> => {
      const result = await client.exec(sandboxId, {
        cmd: buildPollCommand({ files, offsets, withData: false }),
        timeoutMs: POLL_EXEC_TIMEOUT_MS,
      });
      if (result.exitCode !== 0) throw new Error(`Dokploy poll command failed (exit ${result.exitCode}).`);
      const state = parsePollOutput(result.stdout);
      return state;
    };

    const doomed = [files.stdout, files.stderr, files.rc, files.rcTmp, files.pid, ...(stdinPath ? [stdinPath] : [])];
    let cleanedInline = false;

    try {
      await refreshInactivityTimeout(client, sandboxId, config.inactivityTimeoutMs);
      await ensureStagingDir(client, sandboxId, stagingDir);
      if (stdinPath !== null && stdinBytes !== null && !inlineStdin) {
        await client.writeFile(sandboxId, stdinPath, stdinBytes);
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
      const launchCmd = buildLaunchCommand({
        wrapped,
        files,
        stdin: inlineStdin && stdinPath !== null && stdinBytes !== null ? { path: stdinPath, base64: stdinBytes.toString("base64") } : null,
        fastWaitMs: Math.min(FAST_PATH_WAIT_MS, timeoutMs),
        cleanupPaths: doomed,
      });
      const launchOnce = () => client.exec(sandboxId, { cmd: launchCmd, timeoutMs: POLL_EXEC_TIMEOUT_MS });
      const launchFailed = (r: { exitCode: number; stdout: string }) =>
        r.exitCode !== 0 || !(r.stdout.startsWith(FAST_PATH_MARKER) || /^\d+$/.test(r.stdout.trim()));
      let launched = await launchOnce();
      if (launchFailed(launched) && STAGING_MISSING_PATTERN.test(`${launched.stderr}${launched.stdout}`)) {
        // The staging dir vanished (sandbox restarted?): forget it, recreate it and retry once.
        preparedStagingDirs.delete(stagingKey(sandboxId, stagingDir));
        await ensureStagingDir(client, sandboxId, stagingDir);
        launched = await launchOnce();
      }
      if (launchFailed(launched)) {
        const detail = `${launched.stderr}${launched.stdout}`.trim().slice(-500);
        throw new Error(`Failed to start the command in the Dokploy sandbox${detail ? `: ${detail}` : "."}`);
      }

      if (launched.stdout.startsWith(FAST_PATH_MARKER)) {
        const fast = parsePollOutput(launched.stdout);
        if (fast.rc !== null && fast.data.stdout !== null && fast.data.stderr !== null) {
          cleanedInline = true;
          const stdout = fast.data.stdout.toString("utf8");
          const stderr = fast.data.stderr.toString("utf8");
          logDokployExecSummary(params.command, fast.rc, stdout, stderr, Date.now() - startedAt);
          return { exitCode: fast.rc, timedOut: false, signal: null, stdout, stderr };
        }
        throw new Error("Failed to start the command in the Dokploy sandbox: malformed launch output.");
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
        const crashedStderr = `${stderr}The command stopped without reporting an exit code (is setsid installed in the image?).\n`;
        logDokployExecSummary(params.command, 1, stdout, crashedStderr, Date.now() - startedAt);
        return { exitCode: 1, timedOut: false, signal: null, stdout, stderr: crashedStderr };
      }
      const exitCode = timedOut ? TIMED_OUT_EXIT_CODE : (state.rc ?? 1);
      logDokployExecSummary(params.command, exitCode, stdout, stderr, Date.now() - startedAt);
      return { exitCode, timedOut, signal: null, stdout, stderr };
    } catch (error) {
      if (error instanceof DokployApiError && isLostLeaseError(error)) {
        return lostLeaseExecuteResult(error);
      }
      throw error;
    } finally {
      if (!cleanedInline) {
        await client.exec(sandboxId, { cmd: `rm -f -- ${doomed.map(shellQuote).join(" ")}` }).catch(() => undefined);
      }
    }
  },
});

export default plugin;
