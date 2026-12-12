# paperclip-plugin-dokploy-sandbox

Run [Paperclip](https://github.com/paperclipai/paperclip) agent sandboxes on [Dokploy Sandboxes](https://docs.dokploy.com/docs/core/sandboxes): short-lived, isolated Docker containers on your Dokploy server or on any remote server joined to it.

Status: v0, first working version.

## What it does

The plugin registers a Paperclip sandbox provider with the key `dokploy`. For every agent run it:

1. creates a Dokploy Sandbox (`sandbox.create`) and uses the returned `sandboxId` as the lease,
2. copies the workspace in and out (`sandbox.writeFile`, `sandbox.readFile`, plus `tar` inside the sandbox),
3. runs each command over Dokploy's streaming WebSocket and forwards the output to the Paperclip log live,
4. removes the sandbox when the run ends (`sandbox.remove`).

It talks to the Dokploy API directly. There is no bridge or extra service to deploy.

## Setup

1. **Create a Dokploy API key** in Dokploy under Settings, Profile, API/CLI. The key needs the Dokploy **Create** permission on sandboxes (owners and admins have it).
2. **Pick where sandboxes run.** Sandboxes run on the Dokploy server by default. To run them elsewhere, [join a remote server](https://docs.dokploy.com/docs/core/remote-servers) to Dokploy and set `serverId` to its id. On Dokploy Cloud, or when Dokploy is set to "Remote Servers Only", a remote server is required. Prefer a server that does not host your applications.
3. **Provide an image.** The `image` must be pullable by the server and follow [the sandbox contract](reference/SANDBOX-REQUIREMENTS.md):
   - `node` and every agent CLI your runs use (`claude`, `codex`, `gemini`, ...) on `PATH`,
   - `sh`, `tar`, `sha256sum`, `wc`, `dd`, `tee` and `cat` (any normal Linux image has them),
   - a writable `workdir` (default `/home/user`) and home directory. Commands run as a non-root user, so the image's user must own those.
4. **Optional: gVisor.** For stronger isolation install [`runsc`](https://gvisor.dev/docs/user_guide/install/) on the server, register it as a Docker runtime with shared file access (see the Dokploy docs), and set `runtime` to `runsc`. The plugin keeps all its staging files under `workdir`, so it works with gVisor's in-memory `/tmp`.
5. **Install the plugin** in Paperclip by package name (`paperclip-plugin-dokploy-sandbox`) and create an environment with `driver: "sandbox"` and `provider: "dokploy"` under Instance Settings, Environments. Paste the API key there: the manifest marks `apiKey` as a `secret-ref`, so Paperclip stores it as a company secret.

The environment's probe creates a sandbox, runs `node --version`, removes it, and reports the node version or the step that failed.

## Configuration

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `dokployUrl` | yes | | Base URL of Dokploy. Must be `https://`; `http://` is accepted only for `localhost` / `127.0.0.1`. |
| `apiKey` | yes | | Dokploy API key. Stored as a secret. |
| `serverId` | no | Dokploy server | Remote server to run sandboxes on. |
| `image` | yes | | Docker image of the sandbox. |
| `cpu` | no | `2` | CPU limit in cores (0.1 to 64). |
| `memoryMb` | no | `4096` | Memory limit in MB. Swap is disabled. |
| `inactivityTimeoutMs` | no | `1800000` (30 min) | Dokploy removes the sandbox after this long without activity. Refreshed before every command. |
| `maxLifetimeMs` | no | `86400000` (24 h) | Hard lifetime limit. Dokploy caps it at 24 hours. |
| `networkMode` | no | `internet` | `internet` or `isolated` (no network at all). |
| `runtime` | no | Docker default (`runc`) | Docker runtime, for example `runsc` for gVisor. |
| `workdir` | no | `/home/user` | Working directory of the sandbox. Also holds the plugin's staging files in `<workdir>/.paperclip`. |
| `timeoutMs` | no | `1800000` (30 min) | Default per-command timeout. |

## Dokploy limits and how the plugin works around them

| Dokploy limit | Workaround |
| --- | --- |
| No stdin | Stdin is written to `<workdir>/.paperclip/stdin-<uuid>` with `writeFile`, redirected into the command with `< file`, and deleted afterwards. |
| `sandbox.exec` allows at most 10 minutes per command | Every command runs through the streaming WebSocket (`/sandbox-exec`), which has no such cap. The HTTP `exec` is used only for short helper commands. |
| Output is capped at 1 MiB per stream | The command is wrapped so stdout and stderr are also written to files in `<workdir>/.paperclip`. The files are read back and returned, so the result is byte-exact (NUL bytes included) and not limited to 1 MiB. The streamed text is used only for the live log. |
| Files are capped at 10 MiB per call | Files over 8 MiB are moved as numbered parts. Uploads are joined with one `cat` and checked with `sha256sum` against the local hash before they count as written. Downloads are split with `dd`, read part by part and checked against the sandbox's `sha256sum`. |
| Inactivity timeout (5 minutes by default) | `sandbox.setTimeout` is called before every command. Errors from it are ignored. |
| Each call on a remote server opens an SSH connection | At most 4 file transfers are in flight at once. |
| A WebSocket runs one command at a time | A fresh socket is opened per command. |
| `/tmp` is in memory under gVisor and invisible to `writeFile` | All staging files live under `workdir`. |
| A timed-out command must not linger | The WebSocket call passes `timeoutMs` so Dokploy kills the command's process tree. The plugin then also kills the wrapper's process group and returns `timedOut: true` with exit code 124. |

The plugin never logs the API key or puts it in an error message, a command line or a file inside the sandbox.

## v0 limits

- **No workspace retention on stop.** Stopping a lease calls `sandbox.kill` and returns a `stopped` receipt, but Dokploy cannot resume a stopped sandbox and v0 makes no backup. Everything in the sandbox is lost; sync out what you need before the run ends. Release and destroy call `sandbox.remove`.
- No interactive shell and no stdin streaming; stdin is a single file written before the command starts.
- Output is returned to Paperclip as UTF-8 text; bytes that are not valid UTF-8 are replaced.
- Resuming a lease works only while the sandbox is still `running`. Anything else is reported as a lost lease.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

Tests use an in-process fake of the Dokploy API and its WebSocket. They run real `sh` and `tar` locally, so they need a POSIX system. The WebSocket client is Node's built-in `WebSocket` (Node 24 or newer), which accepts the `x-api-key` header, so the package has no WebSocket dependency.

## Reference material

`reference/` holds read-only inputs for the build:

- `reference/cloudflare-plugin/`: the Cloudflare sandbox provider plugin from [satriachandrayw/paperclip-cfbridge](https://github.com/satriachandrayw/paperclip-cfbridge) (MIT), the structure this plugin follows.
- `reference/SANDBOX-REQUIREMENTS.md`: Paperclip's sandbox security contract (MIT, from paperclipai/paperclip).
- `reference/dokploy-sandboxes.md`: the Dokploy Sandboxes documentation page.

## Credits

- The Cloudflare sandbox provider plugin by the Paperclip authors, whose structure and hook contract this plugin mirrors.
- [Paperclip](https://github.com/paperclipai/paperclip) and its plugin SDK.
- [Dokploy](https://dokploy.com) and its Sandboxes API.

## License

MIT
