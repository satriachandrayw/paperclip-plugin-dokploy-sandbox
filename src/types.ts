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
  workdir: string;
  timeoutMs: number;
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

export interface DokployStreamExecRequest {
  cmd: string;
  timeoutMs: number;
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

export interface DokployStreamExecResult {
  exitCode: number;
  timedOut: boolean;
  /** UTF-8 byte counts of the streamed text; the exact bytes are read back from files. */
  streamedStdoutBytes: number;
  streamedStderrBytes: number;
}

/** A file the client can upload in parts: it knows its size and hash and can read any range. */
export interface ByteSource {
  size: number;
  sha256: string;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** Minimal WebSocket surface the client needs (Node's built-in WebSocket satisfies it). */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: any) => void): void;
}

export type SocketFactory = (url: string, init: { headers: Record<string, string> }) => SocketLike;
