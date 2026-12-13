# paperclip-plugin-dokploy-sandbox

Run [Paperclip](https://github.com/paperclipai/paperclip) agent sandboxes on [Dokploy Sandboxes](https://docs.dokploy.com/docs/core/sandboxes): short-lived, isolated Docker containers on your Dokploy server or on any remote server joined to it.

Status: v0, first working version.

## What it does

The plugin registers a Paperclip sandbox provider with the key `dokploy`. For every agent run it:

1. creates a Dokploy Sandbox (`sandbox.create`) and uses the returned `sandboxId` as the lease,
2. copies the workspace in and out (`sandbox.writeFile`, `sandbox.readFile`, plus `tar` inside the sandbox),
3. runs each command detached in the sandbox, polls it with short calls and forwards new output to the Paperclip log every `pollIntervalMs`,
4. removes the sandbox when the run ends (`sandbox.remove`).

It talks to the Dokploy API directly. There is no bridge or extra service to deploy.

## Setup

1. **Create a Dokploy API key** in Dokploy under Settings, Profile, API/CLI. The key needs the Dokploy **Create** permission on sandboxes (owners and admins have it).
2. **Pick where sandboxes run.** Sandboxes run on the Dokploy server by default. To run them elsewhere, [join a remote server](https://docs.dokploy.com/docs/core/remote-servers) to Dokploy and set `serverId` to its id. On Dokploy Cloud, or when Dokploy is set to "Remote Servers Only", a remote server is required. Prefer a server that does not host your applications.
3. **Provide an image.** The `image` must be pullable by the server and follow [the sandbox contract](reference/SANDBOX-REQUIREMENTS.md):
   - `node` and every agent CLI your runs use (`claude`, `codex`, `gemini`, ...) on `PATH`,
   - `sh`, `setsid`, `nohup`, `tar`, `sha256sum`, `base64`, `wc`, `tail`, `head`, `dd` and `cat` (any normal Linux image has them),
   - a writable `workdir` (default `/home/user`) and home directory. Commands run as a non-root user, so the image's user must own those.
4. **Optional: gVisor.** For stronger isolation install [`runsc`](https://gvisor.dev/docs/user_guide/install/) on the server, register it as a Docker runtime with shared file access (see the Dokploy docs), and set `runtime` to `runsc`. The plugin keeps its staging files in `/var/tmp` by default, which is on the container's root filesystem and so works with gVisor's in-memory `/tmp`. Staging stays out of `<cwd>/.paperclip` because Paperclip manages that directory itself during adapter checks and runs.
5. **Install the plugin** in Paperclip by package name (`paperclip-plugin-dokploy-sandbox`) and create an environment with `driver: "sandbox"` and `provider: "dokploy"` under Instance Settings, Environments. Paste the API key there: the manifest marks `apiKey` as a `secret-ref`, so Paperclip stores it as a company secret.

The environment's probe creates a sandbox, runs `node --version`, removes it, and reports the node version or the step that failed.

## Configuration

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `dokployUrl` | yes | | Base URL of Dokploy. Must be `https://`; `http://` is accepted for `localhost`, private-network addresses (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10`, single-label Docker names, `.internal`, `.local`, `.lan`, `.home.arpa`). With `http://` the API key travels unencrypted inside that network. |
| `apiKey` | yes | | Dokploy API key. Stored as a secret. |
| `serverId` | no | Dokploy server | Remote server to run sandboxes on. |
| `image` | yes | | Docker image of the sandbox. |
| `cpu` | no | `2` | CPU limit in cores (0.1 to 64). |
| `memoryMb` | no | `4096` | Memory limit in MB. Swap is disabled. |
| `inactivityTimeoutMs` | no | `1800000` (30 min) | Dokploy removes the sandbox after this long without activity. Refreshed before every command. |
| `maxLifetimeMs` | no | `86400000` (24 h) | Hard lifetime limit. Dokploy caps it at 24 hours. |
| `networkMode` | no | `internet` | `internet` or `isolated` (no network at all). |
| `runtime` | no | Docker default (`runc`) | Docker runtime, for example `runsc` for gVisor. |
| `pidsLimit` | no | Dokploy default | Maximum number of processes in one sandbox, an integer from 16 to 65536. |
| `workdir` | no | `/home/user` | Working directory of the sandbox. |
| `stagingDir` | no | `/var/tmp/paperclip-dokploy-sandbox` | Directory for the plugin's staging files. Must be an absolute path outside `workdir`. |
| `timeoutMs` | no | `1800000` (30 min) | Default per-command timeout. Not limited by Dokploy; may be anything up to `maxLifetimeMs`. |
| `pollIntervalMs` | no | `2000` | How often a running command is polled for new output and its exit code (500 to 60000). |
| `reuseLease` | no | `false` | Keep the sandbox after a run so the next run of the same issue can reuse it; it is removed after `inactivityTimeoutMs` idle. See Reusable leases. |

## Reusable leases

With `reuseLease: true` the plugin declares reusable leases to Paperclip. When a run ends, the sandbox is kept instead of removed, so the next run of the same issue resumes it and skips creating a sandbox and restoring state. On release the plugin kills leftover detached commands, sets the Dokploy inactivity timeout to `inactivityTimeoutMs` and reports the lease as `stopped`; on resume it checks the sandbox is still `running` and refreshes the timeout. Dokploy cannot stop a sandbox, so a kept sandbox keeps running idle and Dokploy removes it after `inactivityTimeoutMs` without activity. Until then it stays listed in Dokploy and holds its CPU and memory limits. Stop-and-retain (`resourceDisposition: "stop_and_retain"` on release, or a stop lease call) always keeps the sandbox running idle until its timeout, even with `reuseLease` off. Release otherwise removes the sandbox when `reuseLease` is off or the run is cancelled; destroy always removes it.

## Dokploy limits and how the plugin works around them

| Dokploy limit | Workaround |
| --- | --- |
| No stdin | Stdin is written to `<stagingDir>/stdin-<uuid>` (inside the launch call up to 64 KiB, otherwise with `writeFile`), redirected into the command with `< file`, and deleted afterwards. |
| No Dokploy call runs longer than 10 minutes (`sandbox.exec` and the WebSocket both reject a larger `timeoutMs`) | Commands run detached (`setsid nohup sh -c ... &`) and the plugin polls with short `sandbox.exec` calls (60 s each) every `pollIntervalMs` until the command writes its exit code to a file. The command's own `timeoutMs` is enforced by the plugin, and every `timeoutMs` sent to Dokploy is clamped to 10 minutes. Output reaches the log at the poll cadence, not instantly. |
| Output is capped at 1 MiB per stream | The command is wrapped so stdout and stderr are also written to files in `<stagingDir>`. The files are read back and returned, so the result is byte-exact (NUL bytes included) and not limited to 1 MiB. Each poll also returns the bytes added since the last poll (at most 256 KiB per stream), which are forwarded to the log. |
| Each Dokploy call costs about 0.7 s | Fast path: the launch call waits up to 1.5 s for the command to finish and, if stdout+stderr total at most 256 KiB, returns them itself, so a short command takes one `sandbox.exec`; stdin up to 64 KiB goes inside that call. Slower or larger commands fall back to polling. |
| Dokploy rejects request bodies over ~10 MiB | The cap is on the encoded request body (measured between 9.3 and 10.7 MiB), so the plugin moves files in 4 MiB parts; larger files are moved as numbered parts. Uploads are joined with one `cat` and checked with `sha256sum` against the local hash before they count as written. Downloads are split with `dd`, read part by part and checked against the sandbox's `sha256sum`. |
| Inactivity timeout (5 minutes by default) | `sandbox.setTimeout` is called before a command, at most once per minute per sandbox. Errors from it are ignored. |
| Each call on a remote server opens an SSH connection | At most 4 file transfers are in flight at once. |
| `/tmp` is in memory under gVisor and invisible to `writeFile` | All staging files live under `stagingDir`, `/var/tmp` by default. |
| A timed-out command must not linger | When `timeoutMs` passes the plugin kills the command's process group and returns `timedOut: true` with exit code 124. |

The plugin never logs the API key or puts it in an error message, a command line or a file inside the sandbox.

## v0 limits

- **No workspace retention on stop.** In v0, stopping a lease kills the sandbox and then removes it (`sandbox.kill`, then `sandbox.remove`), and returns a `destroyed` receipt only after the remove succeeds; a failed remove is an error. Dokploy cannot resume a stopped sandbox and v0 makes no backup, so everything in the sandbox is lost; sync out what you need before the run ends. Release and destroy call `sandbox.remove`.
- No interactive shell and no stdin streaming; stdin is a single file written before the command starts.
- Output is returned to Paperclip as UTF-8 text; bytes that are not valid UTF-8 are replaced.
- Resuming a lease works only while the sandbox is still `running`. Anything else is reported as a lost lease.

## Logging

The plugin logs command exit codes, byte counts and durations only. At debug level each Dokploy API call also gets one `[dokploy call] <procedure> <ms>ms req=<n>B res=<n>B ok=<bool>` line, so slow steps can be split by call type.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

Tests use an in-process fake of the Dokploy API. They run real `sh`, `setsid` and `tar` locally, so they need a Linux system.

## Live check

After `npm run build`, run the plugin against your own Dokploy. It creates one sandbox, runs a few commands (echo, NUL bytes, stdin, 2 MiB of output, a 5 s timeout) and releases it. It never prints the API key.

```bash
DOKPLOY_URL=https://dokploy.example.com DOKPLOY_API_KEY=... npm run smoke
```

Optional: `DOKPLOY_SERVER_ID`, `SMOKE_IMAGE` (default `node:22-slim`), `SMOKE_WORKDIR` (a directory the image's user can write) and `SMOKE_LONG=1` to also run an 11 minute command that proves the 10 minute Dokploy cap is worked around.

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
