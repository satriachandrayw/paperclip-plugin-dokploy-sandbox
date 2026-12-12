import type { DokployDriverConfig } from "./types.js";

const DEFAULT_CPU = 2;
const DEFAULT_MEMORY_MB = 4096;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 1_800_000;
const DEFAULT_MAX_LIFETIME_MS = 86_400_000;
const DEFAULT_NETWORK_MODE = "internet";
const DEFAULT_WORKDIR = "/home/user";
const DEFAULT_TIMEOUT_MS = 1_800_000;
const MAX_TIMEOUT_MS = 86_400_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MIN_POLL_INTERVAL_MS = 500;
const MAX_POLL_INTERVAL_MS = 60_000;
const LOCALHOST_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function readTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readNumber(value: unknown, fallback: number): number {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readInteger(value: unknown, fallback: number): number {
  return Math.trunc(readNumber(value, fallback));
}

function isLocalHost(url: URL): boolean {
  return LOCALHOST_HOSTNAMES.has(url.hostname);
}

export function parseDokployDriverConfig(raw: Record<string, unknown>): DokployDriverConfig {
  return {
    dokployUrl: readTrimmedString(raw.dokployUrl) ?? "",
    apiKey: readTrimmedString(raw.apiKey) ?? "",
    serverId: readTrimmedString(raw.serverId),
    image: readTrimmedString(raw.image) ?? "",
    cpu: readNumber(raw.cpu, DEFAULT_CPU),
    memoryMb: readInteger(raw.memoryMb, DEFAULT_MEMORY_MB),
    inactivityTimeoutMs: readInteger(raw.inactivityTimeoutMs, DEFAULT_INACTIVITY_TIMEOUT_MS),
    maxLifetimeMs: readInteger(raw.maxLifetimeMs, DEFAULT_MAX_LIFETIME_MS),
    networkMode: readTrimmedString(raw.networkMode) ?? DEFAULT_NETWORK_MODE,
    runtime: readTrimmedString(raw.runtime),
    workdir: readTrimmedString(raw.workdir) ?? DEFAULT_WORKDIR,
    timeoutMs: readInteger(raw.timeoutMs, DEFAULT_TIMEOUT_MS),
    pollIntervalMs: readInteger(raw.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
  };
}

export function validateDokployDriverConfig(config: DokployDriverConfig): string[] {
  const errors: string[] = [];

  if (!config.dokployUrl) {
    errors.push("Dokploy sandbox environments require dokployUrl.");
  } else {
    try {
      const url = new URL(config.dokployUrl);
      if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost(url))) {
        errors.push("dokployUrl must use HTTPS unless it points at localhost.");
      } else if (url.username || url.password) {
        errors.push("dokployUrl must not contain credentials.");
      }
    } catch {
      errors.push("dokployUrl must be a valid URL.");
    }
  }

  if (!config.apiKey) {
    errors.push("Dokploy sandbox environments require apiKey.");
  }

  if (!config.image) {
    errors.push("Dokploy sandbox environments require image.");
  }

  if (config.cpu < 0.1 || config.cpu > 64) {
    errors.push("cpu must be between 0.1 and 64.");
  }

  if (config.memoryMb < 64) {
    errors.push("memoryMb must be at least 64.");
  }

  if (config.inactivityTimeoutMs < 1 || config.inactivityTimeoutMs > MAX_TIMEOUT_MS) {
    errors.push("inactivityTimeoutMs must be between 1 and 86400000.");
  }

  if (config.maxLifetimeMs < 1 || config.maxLifetimeMs > MAX_TIMEOUT_MS) {
    errors.push("maxLifetimeMs must be between 1 and 86400000.");
  }

  if (config.networkMode !== "isolated" && config.networkMode !== "internet") {
    errors.push("networkMode must be isolated or internet.");
  }

  if (config.runtime !== null && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(config.runtime)) {
    errors.push("runtime must be a Docker runtime name such as runsc.");
  }

  if (!config.workdir.startsWith("/")) {
    errors.push("workdir must be an absolute POSIX path.");
  }

  if (config.timeoutMs < 1 || config.timeoutMs > Math.max(config.maxLifetimeMs, 1)) {
    errors.push("timeoutMs must be between 1 and maxLifetimeMs.");
  }

  if (config.pollIntervalMs < MIN_POLL_INTERVAL_MS || config.pollIntervalMs > MAX_POLL_INTERVAL_MS) {
    errors.push("pollIntervalMs must be between 500 and 60000.");
  }

  return errors;
}
