import type { DokployDriverConfig } from "./types.js";

/** reuseLease is null when the raw value was not a boolean; validation reports it. */
export type ParsedDokployConfig = DokployDriverConfig & { reuseLease: boolean | null };

const DEFAULT_CPU = 2;
const DEFAULT_MEMORY_MB = 4096;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 1_800_000;
const DEFAULT_MAX_LIFETIME_MS = 86_400_000;
const DEFAULT_NETWORK_MODE = "internet";
const DEFAULT_WORKDIR = "/home/user";
const DEFAULT_STAGING_DIR = "/var/tmp/paperclip-dokploy-sandbox";
const DEFAULT_TIMEOUT_MS = 1_800_000;
const MAX_TIMEOUT_MS = 86_400_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MIN_POLL_INTERVAL_MS = 500;
const MAX_POLL_INTERVAL_MS = 60_000;
const LOCALHOST_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const PRIVATE_HOST_SUFFIXES = [".internal", ".local", ".lan", ".home.arpa"];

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

function readReuseLease(value: unknown): boolean | null {
  if (value === undefined || value === null) return false;
  return typeof value === "boolean" ? value : null;
}

function readPidsLimit(value: unknown): number | null {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return null;
  }
  return Number(value);
}

function parseIpv4(hostname: string): number[] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;

  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }

  return octets;
}

function isPrivateIpv4(hostname: string): boolean {
  const octets = parseIpv4(hostname);
  if (!octets) return false;

  const [a, b] = octets;
  return (
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isPrivateIpv6(hostname: string): boolean {
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const firstGroup = bare.split(":")[0];
  if (!/^[0-9a-f]{1,4}$/i.test(firstGroup)) return false;

  const value = Number.parseInt(firstGroup, 16);
  const firstByte = value >> 8;
  return (firstByte & 0xfe) === 0xfc || (value & 0xffc0) === 0xfe80;
}

function isPrivateHost(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  if (LOCALHOST_HOSTNAMES.has(hostname)) return true;
  if (hostname.includes(":")) return isPrivateIpv6(hostname);
  if (isPrivateIpv4(hostname)) return true;
  if (!hostname.includes(".")) return true;
  return PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

export function parseDokployDriverConfig(raw: Record<string, unknown>): ParsedDokployConfig {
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
    pidsLimit: readPidsLimit(raw.pidsLimit),
    workdir: readTrimmedString(raw.workdir) ?? DEFAULT_WORKDIR,
    stagingDir: readTrimmedString(raw.stagingDir) ?? DEFAULT_STAGING_DIR,
    timeoutMs: readInteger(raw.timeoutMs, DEFAULT_TIMEOUT_MS),
    pollIntervalMs: readInteger(raw.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
    reuseLease: readReuseLease(raw.reuseLease),
  };
}

export function validateDokployDriverConfig(config: ParsedDokployConfig): string[] {
  const errors: string[] = [];

  if (!config.dokployUrl) {
    errors.push("Dokploy sandbox environments require dokployUrl.");
  } else {
    try {
      const url = new URL(config.dokployUrl);
      if (url.protocol !== "https:" && !(url.protocol === "http:" && isPrivateHost(url))) {
        errors.push("dokployUrl must use HTTPS unless it points at localhost or a private network address.");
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

  if (config.pidsLimit !== null && (!Number.isInteger(config.pidsLimit) || config.pidsLimit < 16 || config.pidsLimit > 65536)) {
    errors.push("pidsLimit must be an integer between 16 and 65536.");
  }

  if (!config.workdir.startsWith("/")) {
    errors.push("workdir must be an absolute POSIX path.");
  }

  // Paperclip manages <cwd>/.paperclip itself, so staging must stay outside the worktree.
  const stagingDir = config.stagingDir.replace(/\/+$/, "");
  const workdir = config.workdir.replace(/\/+$/, "");
  if (!stagingDir.startsWith("/") || stagingDir === workdir || stagingDir.startsWith(`${workdir}/`)) {
    errors.push("stagingDir must be an absolute path outside workdir.");
  }

  if (config.timeoutMs < 1 || config.timeoutMs > Math.max(config.maxLifetimeMs, 1)) {
    errors.push("timeoutMs must be between 1 and maxLifetimeMs.");
  }

  if (config.pollIntervalMs < MIN_POLL_INTERVAL_MS || config.pollIntervalMs > MAX_POLL_INTERVAL_MS) {
    errors.push("pollIntervalMs must be between 500 and 60000.");
  }

  if (config.reuseLease === null) {
    errors.push("reuseLease must be a boolean.");
  }

  return errors;
}
