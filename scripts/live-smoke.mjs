#!/usr/bin/env node
// Live check against a real Dokploy. Run `npm run build` first, then:
//   DOKPLOY_URL=https://dokploy.example.com DOKPLOY_API_KEY=... npm run smoke
// Optional: DOKPLOY_SERVER_ID, SMOKE_IMAGE (default node:22-slim), SMOKE_WORKDIR, SMOKE_LONG=1.
import { createHash, randomBytes } from "node:crypto";
import plugin from "../dist/plugin.js";
import { bufferSource, createDokployClient } from "../dist/dokploy-client.js";
import { parseDokployDriverConfig } from "../dist/config.js";

const url = process.env.DOKPLOY_URL;
const secret = process.env.DOKPLOY_API_KEY;
if (!url || !secret) {
  console.error("Set DOKPLOY_URL and DOKPLOY_API_KEY (and optionally DOKPLOY_SERVER_ID, SMOKE_IMAGE, SMOKE_WORKDIR, SMOKE_LONG=1).");
  process.exit(1);
}

const config = {
  dokployUrl: url,
  apiKey: secret,
  image: process.env.SMOKE_IMAGE || "node:22-slim",
  pollIntervalMs: 1000,
  ...(process.env.DOKPLOY_SERVER_ID ? { serverId: process.env.DOKPLOY_SERVER_ID } : {}),
  ...(process.env.SMOKE_WORKDIR ? { workdir: process.env.SMOKE_WORKDIR } : {}),
};
const hooks = plugin.definition;
const base = { driverKey: "dokploy", companyId: "smoke", environmentId: "smoke-env", config };

function describeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(secret).join("[redacted]");
}

function expect(condition, what) {
  if (!condition) throw new Error(`expected ${what}`);
}

let lease = null;
let released = false;
let failed = false;

async function step(name, work) {
  const started = Date.now();
  try {
    await work();
    console.log(`PASS  ${name}  (${Date.now() - started} ms)`);
  } catch (error) {
    failed = true;
    console.log(`FAIL  ${name}  (${Date.now() - started} ms)  ${describeError(error)}`);
    throw error;
  }
}

const run = (command, args, extra = {}) =>
  hooks.onEnvironmentExecute({ ...base, lease, command, args, ...extra });

async function release() {
  const receipt = await hooks.onEnvironmentReleaseLease({
    ...base,
    providerLeaseId: lease.providerLeaseId,
    leaseMetadata: lease.metadata,
  });
  released = true;
  return receipt;
}

try {
  await step("validate", async () => {
    const result = await hooks.onEnvironmentValidateConfig({ driverKey: "dokploy", config });
    expect(result.ok === true, `ok config, got ${JSON.stringify(result.errors ?? [])}`);
  });
  await step("probe", async () => {
    const result = await hooks.onEnvironmentProbe(base);
    expect(result.ok === true, `a passing probe, got: ${result.summary} ${describeError(result.metadata?.error ?? "")}`);
  });
  await step("acquire", async () => {
    lease = await hooks.onEnvironmentAcquireLease({ ...base, runId: `smoke-${Date.now()}` });
    expect(typeof lease.providerLeaseId === "string" && lease.providerLeaseId.length > 0, "a lease id");
  });
  await step("echo", async () => {
    const result = await run("sh", ["-c", "echo hello"]);
    expect(result.exitCode === 0 && result.stdout === "hello\n", `hello, got ${JSON.stringify(result)}`);
  });
  await step("NUL bytes", async () => {
    const result = await run("printf", ["a\\000b\\000c"]);
    expect(result.stdout === "a\u0000b\u0000c", `NUL bytes preserved, got ${JSON.stringify(result.stdout)}`);
  });
  await step("stdin through cat", async () => {
    const result = await run("cat", [], { stdin: "from stdin\n" });
    expect(result.stdout === "from stdin\n", `stdin echoed, got ${JSON.stringify(result.stdout)}`);
  });
  await step("2 MiB of stdout", async () => {
    const result = await run("sh", ["-c", "head -c 2097152 /dev/zero | tr '\\000' x"]);
    expect(result.exitCode === 0 && result.stdout.length === 2 * 1024 * 1024, `2 MiB, got ${result.stdout.length} bytes`);
  });
  await step("5 s timeout on sleep 30", async () => {
    const result = await run("sleep", ["30"], { timeoutMs: 5000 });
    expect(result.timedOut === true && result.exitCode === 124, `exit 124, got ${result.exitCode}`);
  });
  await step("20 MiB file round trip", async () => {
    const client = createDokployClient({ config: parseDokployDriverConfig(config) });
    const bytes = randomBytes(20 * 1024 * 1024);
    const remotePath = `/var/tmp/smoke-${Date.now()}.bin`;
    const sha = (data) => createHash("sha256").update(data).digest("hex");
    await client.uploadFile(lease.providerLeaseId, remotePath, bufferSource(bytes));
    const back = await client.readBytes(lease.providerLeaseId, remotePath);
    await run("rm", ["-f", remotePath]);
    expect(back.byteLength === bytes.byteLength && sha(back) === sha(bytes), "the 20 MiB file to read back with the same sha256");
  });
  await step("20 short commands", async () => {
    const started = Date.now();
    for (let i = 0; i < 20; i += 1) {
      const result = await run("true", []);
      expect(result.exitCode === 0, `exit 0, got ${result.exitCode}`);
    }
    console.log(`INFO  average ${((Date.now() - started) / 20).toFixed(0)} ms per command`);
  });
  if (process.env.SMOKE_LONG === "1") {
    await step("11 minute command", async () => {
      const result = await run("sh", ["-c", "sleep 660; echo done"], { timeoutMs: 900_000 });
      expect(result.exitCode === 0 && result.stdout === "done\n", `done, got ${JSON.stringify(result)}`);
    });
  }
  await step("release", async () => {
    const receipt = await release();
    expect(receipt?.state === "destroyed", `a destroyed receipt, got ${JSON.stringify(receipt)}`);
  });
  await step("reuse: release with stop_and_retain keeps, resume reattaches, destroy removes", async () => {
    const reuseConfig = { ...config, reuseLease: true };
    const reuseBase = { ...base, config: reuseConfig };
    const first = await hooks.onEnvironmentAcquireLease({ ...reuseBase, runId: `smoke-reuse-${Date.now()}` });
    let id = first.providerLeaseId;
    const exec = (l, command, args) => hooks.onEnvironmentExecute({ ...reuseBase, lease: l, command, args });
    try {
      const marker = `/var/tmp/smoke-reuse-${Date.now()}`;
      const wrote = await exec(first, "sh", ["-c", `echo kept > ${marker}`]);
      expect(wrote.exitCode === 0, `the marker file to be written, got ${JSON.stringify(wrote)}`);
      const receipt = await hooks.onEnvironmentReleaseLease({ ...reuseBase, providerLeaseId: id, leaseMetadata: first.metadata, resourceDisposition: "stop_and_retain" });
      expect(receipt?.state === "stopped", `a stopped receipt, got ${JSON.stringify(receipt)}`);
      const resumed = await hooks.onEnvironmentResumeLease({ ...reuseBase, providerLeaseId: id, leaseMetadata: first.metadata });
      expect(resumed.providerLeaseId === id, `the same lease after resume, got ${JSON.stringify(resumed)}`);
      const read = await exec(resumed, "cat", [marker]);
      expect(read.stdout === "kept\n", `the marker file after resume, got ${JSON.stringify(read)}`);
      const destroyed = await hooks.onEnvironmentDestroyLease({ ...reuseBase, providerLeaseId: id, leaseMetadata: first.metadata });
      expect(destroyed?.state === "destroyed", `a destroyed receipt, got ${JSON.stringify(destroyed)}`);
      const gone = await hooks.onEnvironmentResumeLease({ ...reuseBase, providerLeaseId: id, leaseMetadata: first.metadata });
      expect(gone.providerLeaseId === null, `the sandbox to be gone, got ${JSON.stringify(gone)}`);
      id = null;
    } finally {
      if (id) await hooks.onEnvironmentDestroyLease({ ...reuseBase, providerLeaseId: id }).catch(() => undefined);
    }
  });
  await step("stop lease retains, resume reattaches", async () => {
    const stopBase = { ...base };
    const first = await hooks.onEnvironmentAcquireLease({ ...stopBase, runId: `smoke-stop-${Date.now()}` });
    let id = first.providerLeaseId;
    const exec = (l, command, args) => hooks.onEnvironmentExecute({ ...stopBase, lease: l, command, args });
    try {
      const marker = `/var/tmp/smoke-stop-${Date.now()}`;
      const wrote = await exec(first, "sh", ["-c", `echo kept > ${marker}`]);
      expect(wrote.exitCode === 0, `the marker file to be written, got ${JSON.stringify(wrote)}`);
      const receipt = await hooks.onEnvironmentStopLease({ ...stopBase, providerLeaseId: id, leaseMetadata: first.metadata });
      expect(receipt?.state === "stopped", `a stopped receipt, got ${JSON.stringify(receipt)}`);
      const resumed = await hooks.onEnvironmentResumeLease({ ...stopBase, providerLeaseId: id, leaseMetadata: first.metadata });
      expect(resumed.providerLeaseId === id, `the same lease after resume, got ${JSON.stringify(resumed)}`);
      const read = await exec(resumed, "cat", [marker]);
      expect(read.stdout === "kept\n", `the marker file after resume, got ${JSON.stringify(read)}`);
    } finally {
      if (id) await hooks.onEnvironmentDestroyLease({ ...stopBase, providerLeaseId: id }).catch(() => undefined);
    }
  });
} catch {
  // the failing step already printed its line
} finally {
  if (lease?.providerLeaseId && !released) {
    try {
      await release();
      console.log("INFO  lease released after failure");
    } catch (error) {
      failed = true;
      console.log(`FAIL  cleanup release  ${describeError(error)}`);
    }
  }
}

process.exit(failed ? 1 : 0);
