export interface DokployDriverConfig {
  dokployUrl: string;
  apiKey: string;
  serverId: string | null;
  image: string;
  cpu: number;
  memoryMb: number;
  inactivityTimeoutMs: number;
  maxLifetimeMs: number;
  networkMode: string;
  runtime: string | null;
  pidsLimit: number | null;
  workdir: string;
  stagingDir: string;
  timeoutMs: number;
  pollIntervalMs: number;
}

export interface DokployCreateSandboxInput {
  image: string;
  name: string;
  cpu: number;
  memoryMb: number;
  timeoutMs: number;
  maxLifetimeMs: number;
  networkMode: string;
  workdir: string;
  runtime?: string | null;
  serverId?: string | null;
  envVars?: Record<string, string>;
  pidsLimit?: number;
}

export interface DokployCreateSandboxResult {
  sandboxId: string;
}

export interface DokploySandboxInfo {
  sandboxId: string;
  status: string | null;
}

export interface DokployExecRequest {
  cmd: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface DokployExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
}

/** A file the client can upload in parts: it knows its size and hash and can read any range. */
export interface ByteSource {
  size: number;
  sha256: string;
  read(offset: number, length: number): Promise<Uint8Array>;
}
