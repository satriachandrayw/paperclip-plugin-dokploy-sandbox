import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const PLUGIN_ID = "paperclip.dokploy-sandbox-provider";
const PLUGIN_VERSION = "0.1.0";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Dokploy Sandbox Provider",
  description:
    "Sandbox provider plugin that runs each Paperclip agent run in a throwaway Dokploy Sandbox, on the Dokploy server or any remote server joined to it.",
  author: "paperclip-plugin-dokploy-sandbox contributors",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: "dokploy",
      kind: "sandbox_provider",
      displayName: "Dokploy Sandbox",
      description:
        "Runs Paperclip sandbox environments in Dokploy Sandboxes through the Dokploy API.",
      sandboxCapabilities: { reusableLeases: true },
      configSchema: {
        type: "object",
        properties: {
          dokployUrl: {
            type: "string",
            format: "uri",
            description:
              "Base URL of the Dokploy instance. Must be https unless it points at localhost or a private network address. With http the API key travels unencrypted inside that network.",
          },
          apiKey: {
            type: "string",
            format: "secret-ref",
            description:
              "Dokploy API key (Settings -> Profile -> API/CLI). Pasted values are stored as company secrets.",
          },
          serverId: {
            type: "string",
            description: "Dokploy remote server to run sandboxes on. Omit to use the Dokploy server itself.",
          },
          image: {
            type: "string",
            description:
              "Docker image for the sandbox. It must have node and the agent CLIs on PATH, plus sh and tar.",
          },
          cpu: {
            type: "number",
            default: 2,
            description: "CPU limit in cores (0.1 to 64).",
          },
          memoryMb: {
            type: "number",
            default: 4096,
            description: "Memory limit in MB. Swap is disabled.",
          },
          inactivityTimeoutMs: {
            type: "number",
            default: 1800000,
            description:
              "Inactivity time after which Dokploy removes the sandbox. Refreshed before every command.",
          },
          maxLifetimeMs: {
            type: "number",
            default: 86400000,
            description: "Hard lifetime limit of the sandbox. Dokploy caps this at 24 hours.",
          },
          networkMode: {
            type: "string",
            enum: ["isolated", "internet"],
            default: "internet",
            description: "Network access of the sandbox.",
          },
          runtime: {
            type: "string",
            description: "Docker runtime for the sandbox, for example runsc for gVisor. Defaults to runc.",
          },
          pidsLimit: {
            type: "integer",
            minimum: 16,
            maximum: 65536,
            description:
              "Maximum number of processes in one sandbox (Dokploy pidsLimit). Leave empty for Dokploy's default.",
          },
          workdir: {
            type: "string",
            default: "/home/user",
            description: "Working directory of the sandbox.",
          },
          stagingDir: {
            type: "string",
            default: "/var/tmp/paperclip-dokploy-sandbox",
            description:
              "Absolute path outside workdir where the plugin keeps its staging files.",
          },
          timeoutMs: {
            type: "number",
            default: 1800000,
            description: "Default per-command timeout. May be anything up to maxLifetimeMs.",
          },
          pollIntervalMs: {
            type: "number",
            default: 2000,
            minimum: 500,
            description:
              "How often a running command is polled for new output and its exit code. Live log lines arrive at this cadence.",
          },
          reuseLease: {
            type: "boolean",
            default: false,
            description:
              "Keep the sandbox after a run so the next run of the same issue can reuse it; it is removed after inactivityTimeoutMs idle.",
          },
        },
        required: ["dokployUrl", "apiKey", "image"],
      },
    },
  ],
};

export default manifest;
