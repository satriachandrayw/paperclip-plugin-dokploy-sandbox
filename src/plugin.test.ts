import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "test-secret-key-123";
const MIB = 1024 * 1024;

let plugin: typeof import("./plugin.js").default;
let tmp: string;
let workdir: string;
let fake: FakeDokploy;
const events: string[] = [];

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

interface FakeCall {
  procedure: string;
  method: string;
  body: Record<string, unknown>;
  query: Record<string, string>;
}

/** In-process Dokploy API: sandbox paths are real paths under the test's temp dir and exec runs a real `sh -c`. */
class FakeDokploy {
  calls: FakeCall[] = [];
  failures = new Map<string, number>();
  status = "running";
  execOverride: ((cmd: string) => Record<string, unknown> | undefined) | null = null;
  execCommands: string[] = [];
  execTimeouts: unknown[] = [];

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const procedure = url.pathname.replace(/^.*\/api\//, "");
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const query = Object.fromEntries(url.searchParams.entries());
    this.calls.push({ procedure, method: init?.method ?? "GET", body, query });
    events.push(`http:${procedure}`);
    const failure = this.failures.get(procedure);
    if (failure) return json({ message: "boom" }, failure);
    switch (procedure) {
      case "sandbox.create":
        return json({ sandboxId: "sbx-1" });
      case "sandbox.one":
        return json({ sandboxId: query.sandboxId, status: this.status });
      case "sandbox.setTimeout":
      case "sandbox.kill":
      case "sandbox.remove":
        return json({ success: true });
      case "sandbox.exec": {
        this.execCommands.push(String(body.cmd));
        this.execTimeouts.push(body.timeoutMs);
        if (String(body.cmd).includes("setsid nohup sh -c ")) events.push("launch");
        const override = this.execOverride?.(String(body.cmd));
        if (override) return json(override);
        const result = await runShell(String(body.cmd), body.cwd as string | undefined);
        return json({ ...result, timedOut: false, truncated: false });
      }
      case "sandbox.writeFile": {
        const target = String(body.path);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, Buffer.from(String(body.content), "base64"));
        return json({ success: true });
      }
      case "sandbox.readFile": {
        const bytes = await fs.readFile(query.path!).catch(() => null);
        if (!bytes) return json({ message: "not found" }, 404);
        if (bytes.byteLength > 10 * MIB) return json({ message: "file too large" }, 413);
        return json({ content: bytes.toString("base64") });
      }
      default:
        return json({ message: "unknown procedure" }, 404);
    }
  };

  callsTo(procedure: string): FakeCall[] {
    return this.calls.filter((call) => call.procedure === procedure);
  }
}

function config(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    dokployUrl: "https://dokploy.test",
    apiKey: KEY,
    image: "node:24",
    workdir,
    stagingDir: path.join(tmp, "staging"),
    pollIntervalMs: 50,
    ...overrides,
  };
}

function lease(id = "sbx-1") {
  return { providerLeaseId: id, metadata: {} };
}

async function execute(overrides: Record<string, unknown> = {}) {
  return await plugin.definition.onEnvironmentExecute!({
    driverKey: "dokploy",
    companyId: "company-1",
    environmentId: "env-1",
    lease: lease(),
    command: "sh",
    args: ["-c", "echo hi"],
    cwd: tmp,
    config: config(),
    ...overrides,
  } as never);
}

const noopLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });

describe("Dokploy sandbox provider plugin", () => {
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dokploy-plugin-test-"));
    workdir = path.join(tmp, "home");
    fake = new FakeDokploy();
    events.length = 0;
    vi.stubGlobal("fetch", fake.fetch);
    vi.resetModules();
    plugin = (await import("./plugin.js")).default;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("declares the Dokploy environment lifecycle handlers", async () => {
    expect(await plugin.definition.onHealth?.()).toEqual({
      status: "ok",
      message: "Dokploy sandbox provider plugin healthy",
    });
    expect(plugin.definition.onEnvironmentAcquireLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentExecute).toBeTypeOf("function");
  });

  it("normalizes and validates the config with its defaults", async () => {
    const result = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "dokploy",
      config: { dokployUrl: " https://dokploy.example.com ", apiKey: " secret-ref://key ", image: " node:24 ", cpu: "1.5" },
    });

    expect(result).toEqual({
      ok: true,
      normalizedConfig: {
        dokployUrl: "https://dokploy.example.com",
        apiKey: "secret-ref://key",
        serverId: null,
        image: "node:24",
        cpu: 1.5,
        memoryMb: 4096,
        inactivityTimeoutMs: 1_800_000,
        maxLifetimeMs: 86_400_000,
        networkMode: "internet",
        runtime: null,
        pidsLimit: null,
        workdir: "/home/user",
        stagingDir: "/var/tmp/paperclip-dokploy-sandbox",
        timeoutMs: 1_800_000,
        pollIntervalMs: 2000,
        reuseLease: false,
      },
    });
  });

  it("rejects an http dokployUrl that is not localhost", async () => {
    await expect(
      plugin.definition.onEnvironmentValidateConfig?.({
        driverKey: "dokploy",
        config: { dokployUrl: "http://dokploy.example.com", apiKey: "k", image: "node:24" },
      }),
    ).resolves.toEqual({
      ok: false,
      errors: ["dokployUrl must use HTTPS unless it points at localhost or a private network address."],
    });

    await expect(
      plugin.definition.onEnvironmentValidateConfig?.({
        driverKey: "dokploy",
        config: { dokployUrl: "http://localhost:3000", apiKey: "k", image: "node:24" },
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it.each([
    "http://10.1.2.3:3000",
    "http://172.23.0.1:13000",
    "http://192.168.1.10",
    "http://100.64.0.1:3000",
    "http://169.254.1.1:3000",
    "http://127.5.0.1:3000",
    "http://[fd00::1]:3000",
    "http://[fe80::1]:3000",
    "http://dokploy:3000",
    "http://dokploy.internal",
    "http://dokploy.local",
    "http://dokploy.lan",
    "http://dokploy.home.arpa",
  ])("accepts an http dokployUrl on a private network address", async (dokployUrl) => {
    await expect(
      plugin.definition.onEnvironmentValidateConfig?.({
        driverKey: "dokploy",
        config: { dokployUrl, apiKey: "k", image: "node:24" },
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it.each([
    "http://172.32.0.1",
    "http://8.8.8.8",
    "http://11.0.0.1",
    "http://10.0.0.1.example.com",
    "http://dokploy.example.com",
  ])("rejects an http dokployUrl on a public address", async (dokployUrl) => {
    await expect(
      plugin.definition.onEnvironmentValidateConfig?.({
        driverKey: "dokploy",
        config: { dokployUrl, apiKey: "k", image: "node:24" },
      }),
    ).resolves.toEqual({
      ok: false,
      errors: ["dokployUrl must use HTTPS unless it points at localhost or a private network address."],
    });
  });

  it.each(["relative/dir", "/", "/home/user", "/home/user/.staging"])(
    "rejects a stagingDir inside the workdir or not absolute",
    async (stagingDir) => {
      await expect(
        plugin.definition.onEnvironmentValidateConfig?.({
          driverKey: "dokploy",
          config: {
            dokployUrl: "https://dokploy.test",
            apiKey: "k",
            image: "node:24",
            workdir: "/home/user",
            stagingDir,
          },
        }),
      ).resolves.toEqual({
        ok: false,
        errors: ["stagingDir must be an absolute path outside workdir."],
      });
    },
  );

  it("reports every missing or invalid field", async () => {
    await expect(
      plugin.definition.onEnvironmentValidateConfig?.({
        driverKey: "dokploy",
        config: { networkMode: "bridge", workdir: "relative", cpu: 0 },
      }),
    ).resolves.toEqual({
      ok: false,
      errors: [
        "Dokploy sandbox environments require dokployUrl.",
        "Dokploy sandbox environments require apiKey.",
        "Dokploy sandbox environments require image.",
        "cpu must be between 0.1 and 64.",
        "networkMode must be isolated or internet.",
        "workdir must be an absolute POSIX path.",
      ],
    });
  });

  it("acquire creates a sandbox and returns its id as the lease", async () => {
    const result = await plugin.definition.onEnvironmentAcquireLease?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      config: config({ serverId: "srv-1", runtime: "runsc" }),
    } as never);

    expect(result).toEqual({
      providerLeaseId: "sbx-1",
      metadata: { provider: "dokploy", remoteCwd: workdir, fileTransfer: true },
    });
    const create = fake.callsTo("sandbox.create");
    expect(create).toHaveLength(1);
    expect(create[0]!.body).toEqual({
      image: "node:24",
      name: "pc-run-1",
      cpu: 2,
      memoryMb: 4096,
      timeoutMs: 1_800_000,
      maxLifetimeMs: 86_400_000,
      networkMode: "internet",
      runtime: "runsc",
      workdir,
      serverId: "srv-1",
    });
  });

  it("cuts the sandbox name to 63 characters and honours requestedCwd", async () => {
    const result = await plugin.definition.onEnvironmentAcquireLease?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "r".repeat(100),
      requestedCwd: " /workspace/project ",
      config: config(),
    } as never);

    expect(String(fake.callsTo("sandbox.create")[0]!.body.name)).toHaveLength(63);
    expect(result?.metadata).toMatchObject({ remoteCwd: "/workspace/project" });
    expect(fake.callsTo("sandbox.create")[0]!.body).not.toHaveProperty("serverId");
    expect(fake.callsTo("sandbox.create")[0]!.body).not.toHaveProperty("runtime");
  });

  it("passes pidsLimit to sandbox.create when configured", async () => {
    await plugin.definition.onEnvironmentAcquireLease?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      config: config({ pidsLimit: 256 }),
    } as never);

    expect(fake.callsTo("sandbox.create")[0]!.body).toMatchObject({ pidsLimit: 256 });
  });

  it("omits pidsLimit when not configured", async () => {
    await plugin.definition.onEnvironmentAcquireLease?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      config: config(),
    } as never);

    expect(fake.callsTo("sandbox.create")[0]!.body).not.toHaveProperty("pidsLimit");
  });

  it("rejects a pidsLimit outside 16..65536", async () => {
    for (const pidsLimit of [15, 65537, 20.5, "abc"]) {
      await expect(
        plugin.definition.onEnvironmentValidateConfig?.({ driverKey: "dokploy", config: config({ pidsLimit, pollIntervalMs: 2000 }) }),
      ).resolves.toEqual({ ok: false, errors: ["pidsLimit must be an integer between 16 and 65536."] });
    }
    await expect(
      plugin.definition.onEnvironmentValidateConfig?.({ driverKey: "dokploy", config: config({ pidsLimit: 16, pollIntervalMs: 2000 }) }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("resumes a running sandbox and reports anything else as a lost lease", async () => {
    const resume = () =>
      plugin.definition.onEnvironmentResumeLease?.({
        driverKey: "dokploy",
        companyId: "company-1",
        environmentId: "env-1",
        providerLeaseId: "sbx-1",
        leaseMetadata: { remoteCwd: "/workspace/project" },
        config: config(),
      } as never);

    await expect(resume()).resolves.toEqual({
      providerLeaseId: "sbx-1",
      metadata: { provider: "dokploy", remoteCwd: "/workspace/project", fileTransfer: true, resumedLease: true },
    });

    fake.status = "killed";
    const expired = { providerLeaseId: null, metadata: { provider: "dokploy", expired: true } };
    await expect(resume()).resolves.toEqual(expired);

    fake.status = "running";
    fake.failures.set("sandbox.one", 404);
    await expect(resume()).resolves.toEqual(expired);

    fake.failures.set("sandbox.one", 500);
    await expect(resume()).rejects.toThrow(/sandbox\.one/);
  });

  it("release returns a destroyed receipt after remove succeeds", async () => {
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      providerLeaseId: "sbx-1",
      config: config(),
    } as never);

    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
    expect(fake.callsTo("sandbox.remove")).toHaveLength(1);
    expect(fake.callsTo("sandbox.remove")[0]!.body).toEqual({ sandboxId: "sbx-1" });
  });

  it("release throws and returns no receipt when remove fails", async () => {
    fake.failures.set("sandbox.remove", 500);

    await expect(
      plugin.definition.onEnvironmentReleaseLease?.({
        driverKey: "dokploy",
        companyId: "company-1",
        environmentId: "env-1",
        providerLeaseId: "sbx-1",
        config: config(),
      } as never),
    ).rejects.toThrow(/sandbox\.remove/);
  });

  const releaseParams = (extra: Record<string, unknown> = {}, cfg: Record<string, unknown> = {}) =>
    ({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      providerLeaseId: "sbx-1",
      config: config({ inactivityTimeoutMs: 600_000, ...cfg }),
      ...extra,
    }) as never;

  it("declares reusable leases", async () => {
    const manifest = (await import("./manifest.js")).default;
    const driver = manifest.environmentDrivers![0]! as unknown as {
      sandboxCapabilities?: unknown;
      configSchema: { properties: Record<string, { type: string; default: unknown }> };
    };
    expect(driver.sandboxCapabilities).toEqual({ reusableLeases: true });
    expect(driver.configSchema.properties.reuseLease).toMatchObject({ type: "boolean", default: false });
  });

  it("keeps the sandbox on release when reuseLease is on", async () => {
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.(releaseParams({}, { reuseLease: true }));
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "stopped" });
    expect(fake.callsTo("sandbox.remove")).toHaveLength(0);
    expect(fake.callsTo("sandbox.setTimeout")).toHaveLength(1);
    expect(fake.callsTo("sandbox.setTimeout")[0]!.body).toEqual({ sandboxId: "sbx-1", timeoutMs: 600_000 });
  });

  it("retains the sandbox on release with stop_and_retain", async () => {
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.(
      releaseParams({ resourceDisposition: "stop_and_retain" }),
    );
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "stopped" });
    expect(fake.callsTo("sandbox.remove")).toHaveLength(0);
    expect(fake.callsTo("sandbox.setTimeout")[0]!.body).toEqual({ sandboxId: "sbx-1", timeoutMs: 600_000 });
  });

  it("retains the sandbox on release with stop_and_retain and cancelActiveWork", async () => {
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.(
      releaseParams({ resourceDisposition: "stop_and_retain", cancelActiveWork: true }),
    );
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "stopped" });
    expect(fake.callsTo("sandbox.exec")).toHaveLength(1);
    expect(fake.callsTo("sandbox.remove")).toHaveLength(0);
  });

  it("reports destroyed when a sandbox to retain is already gone", async () => {
    fake.failures.set("sandbox.exec", 404);
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.(
      releaseParams({ resourceDisposition: "stop_and_retain" }),
    );
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
    expect(fake.callsTo("sandbox.remove")).toHaveLength(0);
  });

  it("removes the sandbox on release when reuseLease is off", async () => {
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.(releaseParams());
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
    expect(fake.callsTo("sandbox.remove")).toHaveLength(1);
    expect(fake.callsTo("sandbox.setTimeout")).toHaveLength(0);
  });

  it("removes the sandbox on release when cancelActiveWork is set even with reuseLease", async () => {
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.(
      releaseParams({ cancelActiveWork: true }, { reuseLease: true }),
    );
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
    expect(fake.callsTo("sandbox.remove")).toHaveLength(1);
  });

  it("reports destroyed when destroying a sandbox Dokploy no longer has", async () => {
    fake.failures.set("sandbox.remove", 404);
    const receipt = await plugin.definition.onEnvironmentDestroyLease?.(releaseParams() as never);
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
  });

  it("reports destroyed when releasing a sandbox Dokploy no longer has", async () => {
    fake.failures.set("sandbox.remove", 404);
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.(releaseParams());
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
  });

  it("still fails a destroy when Dokploy refuses the remove for another reason", async () => {
    fake.failures.set("sandbox.remove", 409);
    await expect(plugin.definition.onEnvironmentDestroyLease?.(releaseParams() as never)).rejects.toThrow();
  });

  it("reports destroyed when a kept sandbox is already gone", async () => {
    fake.failures.set("sandbox.exec", 404);
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.(releaseParams({}, { reuseLease: true }));
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
    expect(fake.callsTo("sandbox.remove")).toHaveLength(0);
  });

  it("resumes a kept sandbox and refreshes its timeout", async () => {
    const resumed = await plugin.definition.onEnvironmentResumeLease?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      providerLeaseId: "sbx-1",
      leaseMetadata: {},
      config: config({ inactivityTimeoutMs: 600_000, reuseLease: true }),
    } as never);
    expect(resumed).toMatchObject({ providerLeaseId: "sbx-1" });
    expect(fake.callsTo("sandbox.setTimeout")[0]!.body).toEqual({ sandboxId: "sbx-1", timeoutMs: 600_000 });
    // the per-sandbox cache was forgotten, so the next execute refreshes again
    await execute();
    expect(fake.callsTo("sandbox.setTimeout")).toHaveLength(2);
  });

  it("rejects a non-boolean reuseLease", async () => {
    await expect(
      plugin.definition.onEnvironmentValidateConfig?.({
        driverKey: "dokploy",
        config: config({ reuseLease: "yes", pollIntervalMs: 2000 }),
      }),
    ).resolves.toEqual({ ok: false, errors: ["reuseLease must be a boolean."] });
  });

  it("destroy returns a destroyed receipt only after remove succeeds", async () => {
    const params = {
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      providerLeaseId: "sbx-1",
      config: config(),
    } as never;

    await expect(plugin.definition.onEnvironmentDestroyLease?.(params)).resolves.toEqual({
      providerLeaseId: "sbx-1",
      state: "destroyed",
    });

    fake.failures.set("sandbox.remove", 502);
    await expect(plugin.definition.onEnvironmentDestroyLease?.(params)).rejects.toThrow(/sandbox\.remove/);
  });

  const stopParams = () =>
    ({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      providerLeaseId: "sbx-1",
      config: config({ inactivityTimeoutMs: 600_000 }),
    }) as never;

  it("retains the sandbox on stop lease", async () => {
    const receipt = await plugin.definition.onEnvironmentStopLease?.(stopParams());
    expect(receipt).toEqual({ providerLeaseId: "sbx-1", state: "stopped" });
    expect(fake.callsTo("sandbox.kill")).toHaveLength(0);
    expect(fake.callsTo("sandbox.remove")).toHaveLength(0);
    expect(fake.callsTo("sandbox.setTimeout")[0]!.body).toEqual({ sandboxId: "sbx-1", timeoutMs: 600_000 });
  });

  it("stop lease throws and returns no receipt when the retain fails", async () => {
    fake.failures.set("sandbox.setTimeout", 502);
    await expect(plugin.definition.onEnvironmentStopLease?.(stopParams())).rejects.toThrow(/sandbox\.setTimeout/);
    expect(fake.callsTo("sandbox.remove")).toHaveLength(0);
  });

  it("probe creates a sandbox, reports the node version and removes the sandbox", async () => {
    fake.execOverride = (cmd) =>
      cmd === "node --version"
        ? { stdout: "v24.11.0\n", stderr: "", exitCode: 0, timedOut: false, truncated: false }
        : undefined;

    const result = await plugin.definition.onEnvironmentProbe?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      config: config(),
    } as never);

    expect(result).toMatchObject({ ok: true, metadata: { provider: "dokploy", nodeVersion: "v24.11.0" } });
    expect(result?.summary).toContain("v24.11.0");
    expect(events).toEqual(["http:sandbox.create", "http:sandbox.exec", "http:sandbox.remove"]);
  });

  it("probe names the failing step and still removes the sandbox", async () => {
    fake.execOverride = () => ({ stdout: "", stderr: "node: not found", exitCode: 127, timedOut: false, truncated: false });

    const result = await plugin.definition.onEnvironmentProbe?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      config: config(),
    } as never);

    expect(result).toMatchObject({ ok: false, metadata: { step: "run node --version" } });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(fake.callsTo("sandbox.remove")).toHaveLength(1);

    fake.execOverride = null;
    fake.failures.set("sandbox.create", 500);
    const createFailure = await plugin.definition.onEnvironmentProbe?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      config: config(),
    } as never);
    expect(createFailure).toMatchObject({ ok: false, metadata: { step: "create sandbox" } });
    expect(fake.callsTo("sandbox.remove")).toHaveLength(1);
  });

  it("realize workspace creates the working directory", async () => {
    const remote = path.join(tmp, "workspace", "project");

    const result = await plugin.definition.onEnvironmentRealizeWorkspace?.({
      driverKey: "dokploy",
      companyId: "company-1",
      environmentId: "env-1",
      lease: { providerLeaseId: "sbx-1", metadata: { remoteCwd: remote } },
      workspace: { localPath: "/host/project", metadata: {} },
      config: config(),
    } as never);

    expect(result).toEqual({ cwd: remote, metadata: { provider: "dokploy", remoteCwd: remote } });
    expect((await fs.stat(remote)).isDirectory()).toBe(true);
  });

  it("keeps staging files outside the workdir by default", async () => {
    const result = await execute({ config: config({ workdir: "/home/user", stagingDir: undefined }) });

    expect(result).toMatchObject({ exitCode: 0, stdout: "hi\n" });
    const commands = fake.execCommands.join("\n");
    expect(commands).toContain("/var/tmp/paperclip-dokploy-sandbox/out-");
    expect(commands).not.toContain("/home/user/.paperclip");
  });

  it("uses a configured stagingDir", async () => {
    const stagingDir = path.join(tmp, "custom-staging");

    const result = await execute({ config: config({ stagingDir }) });

    expect(result).toMatchObject({ exitCode: 0, stdout: "hi\n" });
    expect(fake.execCommands.join("\n")).toContain(`${stagingDir}/out-`);
    expect((await fs.stat(stagingDir)).isDirectory()).toBe(true);
  });

  it("execute stages stdin in a file and removes it afterwards", async () => {
    const result = await execute({ command: "cat", args: [], stdin: "hello from stdin\n" });

    expect(result).toEqual({ exitCode: 0, timedOut: false, signal: null, stdout: "hello from stdin\n", stderr: "" });
    const launch = fake.execCommands.find((cmd) => cmd.includes("setsid nohup sh -c "))!;
    expect(launch).toMatch(/\/staging\/stdin-[0-9a-f-]+/);
    expect(launch).toContain(" < ");
    const leftovers = await fs.readdir(path.join(tmp, "staging"));
    expect(leftovers.filter((name) => name.startsWith("stdin-") || name.startsWith("out-"))).toEqual([]);
  });

  it("sends small stdin inline and large stdin through writeFile", async () => {
    const small = await execute({ command: "cat", args: [], stdin: "small\n" });
    expect(small).toMatchObject({ exitCode: 0, stdout: "small\n" });
    expect(fake.callsTo("sandbox.writeFile").filter((c) => String(c.body.path).includes("stdin-"))).toHaveLength(0);

    const bigInput = "x".repeat(64 * 1024 + 1);
    const big = await execute({ command: "cat", args: [], stdin: bigInput });
    expect(big?.stdout).toBe(bigInput);
    const writes = fake.callsTo("sandbox.writeFile").filter((c) => String(c.body.path).includes("stdin-"));
    expect(writes).toHaveLength(1);
    expect(Buffer.from(String(writes[0]!.body.content), "base64").toString("utf8")).toBe(bigInput);

    const exactly = "y".repeat(64 * 1024);
    const edge = await execute({ command: "cat", args: [], stdin: exactly });
    expect(edge?.stdout).toBe(exactly);
    expect(fake.callsTo("sandbox.writeFile").filter((c) => String(c.body.path).includes("stdin-"))).toHaveLength(1);
  });

  it("returns a short command from the launch call alone", async () => {
    await execute();
    fake.calls.length = 0;
    fake.execCommands.length = 0;

    const result = await execute({ command: "printf", args: ["a\\000b"] });

    expect(result).toEqual({ exitCode: 0, timedOut: false, signal: null, stdout: "a\u0000b", stderr: "" });
    expect(fake.callsTo("sandbox.exec")).toHaveLength(1);
    expect(fake.callsTo("sandbox.readFile")).toHaveLength(0);
    expect(fake.callsTo("sandbox.writeFile")).toHaveLength(0);
    const leftovers = await fs.readdir(path.join(tmp, "staging"));
    expect(leftovers).toEqual([]);
  });

  it("falls back to polling when the command outlives the fast-path window", async () => {
    const result = await execute({ command: "sh", args: ["-c", "sleep 2; echo late; exit 4"] });

    expect(result).toEqual({ exitCode: 4, timedOut: false, signal: null, stdout: "late\n", stderr: "" });
    expect(fake.execCommands.some((cmd) => cmd.includes("kill -0"))).toBe(true);
    expect(fake.callsTo("sandbox.readFile").length).toBeGreaterThan(0);
  });

  it("falls back to polling when output exceeds the fast-path size", async () => {
    const size = 256 * 1024 + 1;
    const result = await execute({ command: "sh", args: ["-c", `head -c ${size} /dev/zero | tr '\\000' x`] });

    expect(result?.exitCode).toBe(0);
    expect(result?.stdout.length).toBe(size);
    expect(fake.execCommands.some((cmd) => cmd.includes("kill -0"))).toBe(true);
    expect(fake.callsTo("sandbox.readFile").length).toBeGreaterThan(0);
  });

  it("calls setTimeout at most once per minute per sandbox", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      await execute();
      await execute();
      expect(fake.callsTo("sandbox.setTimeout")).toHaveLength(1);
      await execute({ lease: lease("sbx-2") });
      expect(fake.callsTo("sandbox.setTimeout")).toHaveLength(2);
      vi.setSystemTime(new Date("2026-01-01T00:01:01Z"));
      await execute();
      expect(fake.callsTo("sandbox.setTimeout")).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("execute returns stdout with NUL bytes unchanged", async () => {
    const result = await execute({ command: "printf", args: ["a\\000b\\000c"] });

    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(result?.stdout).toBe("a\u0000b\u0000c");
    expect(result?.stdout.length).toBe(5);
    expect(result?.stderr).toBe("");
  });

  it("execute returns exit code 124 when the command times out", async () => {
    const startedAt = Date.now();

    const result = await execute({ command: "sleep", args: ["30"], timeoutMs: 300 });

    expect(result).toMatchObject({ exitCode: 124, timedOut: true, signal: null });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    const leftovers = await fs.readdir(path.join(tmp, "staging"));
    expect(leftovers.filter((name) => name.startsWith("out-"))).toEqual([]);
  });

  it("execute refreshes the inactivity timeout before the first command", async () => {
    await execute({ config: config({ inactivityTimeoutMs: 900_000 }) });

    const launchIndex = events.indexOf("launch");
    expect(launchIndex).toBeGreaterThan(-1);
    expect(events.slice(0, launchIndex).filter((event) => event === "http:sandbox.setTimeout")).toHaveLength(1);
    const refreshes = fake.callsTo("sandbox.setTimeout");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.body).toEqual({ sandboxId: "sbx-1", timeoutMs: 900_000 });
  });

  it("execute carries on when refreshing the inactivity timeout fails", async () => {
    fake.failures.set("sandbox.setTimeout", 500);

    const result = await execute();

    expect(result).toMatchObject({ exitCode: 0, stdout: "hi\n" });
  });

  it("execute passes env and cwd, returns stderr and the real exit code", async () => {
    const result = await execute({
      command: "sh",
      args: ["-c", 'printf %s "$GREETING"; pwd >&2; exit 3'],
      env: { GREETING: "it's a b" },
      cwd: tmp,
    });

    expect(result).toMatchObject({ exitCode: 3, timedOut: false, stdout: "it's a b" });
    expect(result?.stderr.trim()).toBe(tmp);
  });

  it("never logs command output", async () => {
    const logger = noopLogger();
    await plugin.definition.setup?.({ logger } as never);

    const result = await execute({
      command: "sh",
      args: ["-c", "echo SECRET-MARKER-123; echo SECRET-MARKER-123 >&2"],
    });

    expect(result).toMatchObject({ exitCode: 0, stdout: "SECRET-MARKER-123\n", stderr: "SECRET-MARKER-123\n" });
    const logged = [logger.info, logger.warn, logger.error, logger.debug].flatMap((fn) => fn.mock.calls.flat());
    expect(logged.some((arg) => JSON.stringify(arg).includes("SECRET-MARKER-123"))).toBe(false);
  });

  it("never puts paths, ids or content into call events", async () => {
    const logger = noopLogger();
    await plugin.definition.setup?.({ logger } as never);

    const marker = "SECRET-MARKER-456";
    await execute({
      command: "sh",
      args: ["-c", `echo ${marker} > ${tmp}/${marker}.txt; cat ${tmp}/${marker}.txt`],
      env: { MARKER_ENV: marker },
      stdin: `${marker}\n`.repeat(2),
      cwd: tmp,
    });

    const lines = logger.debug.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[dokploy call]"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatch(/^\[dokploy call\] sandbox\.\w+ \d+ms req=\d+B res=\d+B ok=(true|false)$/);
    }
    const logged = [logger.info, logger.warn, logger.error, logger.debug].flatMap((fn) => fn.mock.calls.flat());
    expect(logged.some((arg) => JSON.stringify(arg).includes(marker))).toBe(false);
    expect(logged.some((arg) => JSON.stringify(arg).includes("sbx-1"))).toBe(false);
  });

  it("logs one summary line per command at debug level", async () => {
    const logger = noopLogger();
    await plugin.definition.setup?.({ logger } as never);
    logger.info.mockClear();

    await execute({ command: "sh", args: ["-c", "echo hello; echo oops >&2; exit 3"] });

    const lines = logger.debug.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[dokploy exec]"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[dokploy exec\] sh exit=3 stdout=6 bytes stderr=5 bytes ms=\d+$/);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("execute runs a command longer than the Dokploy exec limit by polling", async () => {
    const result = await execute({
      command: "sh",
      args: ["-c", "sleep 3; echo done"],
      timeoutMs: 1_800_000,
    });

    expect(result).toMatchObject({ exitCode: 0, timedOut: false, stdout: "done\n" });
    expect(fake.execCommands.filter((cmd) => cmd.includes("kill -0")).length).toBeGreaterThanOrEqual(2);
    for (const timeout of fake.execTimeouts) {
      expect(Number(timeout)).toBeLessThanOrEqual(600_000);
    }
    expect(fake.execCommands.some((cmd) => cmd.includes("setsid nohup sh -c "))).toBe(true);
  });

  it("execute reads the exit code from the rc file", async () => {
    const result = await execute({ command: "sh", args: ["-c", "echo oops >&2; exit 7"] });

    expect(result).toEqual({ exitCode: 7, timedOut: false, signal: null, stdout: "", stderr: "oops\n" });
  });

  it("execute reports a command that died without writing an rc file", async () => {
    fake.execOverride = (cmd) =>
      cmd.includes("setsid nohup sh -c ") ? { stdout: "999999\n", stderr: "", exitCode: 0, timedOut: false, truncated: false } : undefined;

    const result = await execute();

    expect(result).toMatchObject({ exitCode: 1, timedOut: false });
    expect(result?.stderr).toContain("without reporting an exit code");
  });

  it("execute does not log bridge-channel traffic and strips its marker variable", async () => {
    const logger = noopLogger();
    await plugin.definition.setup?.({ logger } as never);
    logger.info.mockClear();

    const result = await execute({
      command: "sh",
      args: ["-c", 'echo "channel=${PAPERCLIP_SANDBOX_EXEC_CHANNEL:-unset} keep=$KEEP_ME"'],
      env: { PAPERCLIP_SANDBOX_EXEC_CHANNEL: "bridge", KEEP_ME: "visible" },
    });

    expect(result?.stdout).toBe("channel=unset keep=visible\n");
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("execute reports a lost lease the way the reference does", async () => {
    fake.failures.set("sandbox.exec", 404);

    const result = await execute();

    expect(result).toMatchObject({ exitCode: 1, timedOut: false, signal: null, stdout: "" });
    expect(result?.stderr).toContain("404");
    expect(result?.stderr).not.toContain(KEY);
  });

  it("execute without a lease id returns a failed result", async () => {
    const result = await execute({ lease: { providerLeaseId: null, metadata: {} } });

    expect(result).toEqual({
      exitCode: 1,
      timedOut: false,
      signal: null,
      stdout: "",
      stderr: "No provider lease ID available for execution.\n",
    });
  });

  it("execute reads output larger than one file part back in parts", async () => {
    const result = await execute({
      command: "sh",
      args: ["-c", "head -c 9437184 /dev/zero | tr '\\000' 'x'"],
    });

    expect(result?.exitCode).toBe(0);
    expect(result?.stdout.length).toBe(9 * MIB);
  }, 60_000);
});
