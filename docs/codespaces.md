# Develop in GitHub Codespaces

Codespaces is an optional Linux development environment for the TypeScript core,
static MCP server, tests, and local conversion example. It does not connect to
SOLIDWORKS on your Windows PC. Keep CAD models and the Windows approval runtime
on that PC; no remote bridge, Windows credentials, CAD upload, or auto-approval
is configured here.

## Create the environment

1. Open the repository on GitHub while signed into an account with access. For
   this private repository, use https://github.com/plaeroi/open-engineering-mcp.
2. Select **Code → Codespaces → Create codespace on master**. If a different
   creation screen appears, select the master branch and the repository's
   dev-container configuration. Choose a small available machine for this prototype.
3. Wait for the container setup and `npm ci` to finish. The checked-in configuration
   uses the official Node.js 24 Debian Bookworm development image and the `node`
   user. It installs lockfile dependencies; no Copilot subscription is required.
4. Open **Terminal → New Terminal**. Confirm that `pwd` is the repository root
   (normally `/workspaces/open-engineering-mcp`), then run:

```bash
node --version
npm run check
npm run format:check
```

Node should report version 24.x. A passing Linux suite skips native Windows tests;
those are covered separately by Windows CI, not by Codespaces. If npm reports
ENOENT for package.json, change into the repository directory before retrying:

```bash
cd /workspaces/open-engineering-mcp
```

No personal tokens or Codespaces secrets are needed to install or test the project.
The image tag tracks Node.js 24 image updates; it is not a fixed image digest.

## Try the default MCP server

```bash
npm run dev
```

This process speaks MCP over stdin/stdout. It waits for a compatible MCP client;
it is not a web application and does not show a web URL. The default discovery
surface contains `get_project_status`, `platform://overview`, and
`plan-application-connector`. Stop a manually launched server with Ctrl+C.
There are no configured forwarded ports or automatically started servers.

For an automated protocol check without configuring an AI client:

```bash
node --import tsx --test tests/server-discovery.test.ts
```

## Optional Linux approval example

In the first repository terminal, create a fresh private directory in the
container user's home, outside the checked-out source tree, and start the demo:

```bash
export OPEN_ENGINEERING_APPROVAL_DATA_DIR="$(mktemp -d "$HOME/.open-engineering-demo.XXXXXX")"
npm run demo:approval -- 1250
```

Keep that terminal waiting. Open a second repository terminal and run the exact
`npm run approvals -- ...` command printed by the demo. It uses a Linux socket
path and device/inode pin; it does not require PowerShell. Verify its reply is
`"ok": true, "changed": true`, then press Enter in the first terminal. Expected
result is `{"metres":1.25,"unit":"m"}`. Each new request needs its own approval;
old commands do not transfer between demo sessions. The second terminal does
not need the first terminal's environment variable because the printed command
contains the listener endpoint.

For the same Linux flow as a noninteractive regression, including replay rejection:

```bash
node --import tsx --test tests/unix-approval-channel.test.ts
```

The directory is disposable test state inside the codespace. It is not a backup
of Windows security history and should contain no real CAD or engineering data.
Read [local operations](local-operations.md) for archive limits and recovery.

## Keep SOLIDWORKS on Windows

Run `inspect:solidworks`, `inspect:solidworks-part`, `inspect:solidworks-units`,
`mcp:solidworks`, and `verify:mcp:solidworks` only in the configured local Windows
repository with SOLIDWORKS installed. A cloud container cannot attach to the
Windows COM session on your PC. Windows approvals stay on that PC. Do not copy
a Windows approval data directory or executable path into a Codespace to try
to make these commands work.

## Restart, rebuild, and stop

- A normal reopen reuses the environment. After a lockfile change, run `npm ci`.
- After changing devcontainer.json, use the command palette's
  **Codespaces: Rebuild Container** command, then rerun the checks.
- If setup fails, inspect the creation log and retry `npm ci` from the repository
  root after resolving the reported dependency/network error. Do not weaken
  approval checks or install Windows CAD software in the container.
- Commit and push work you want to keep before deleting a codespace. Git-ignored
  databases and uncommitted files are not preserved by a push.
- Stop the codespace from GitHub's Codespaces page when finished. Codespaces uses
  your account's included usage or billing allowance; stopping compute does not
  delete stored data. Review your GitHub usage settings before creating one.

## Verification scope

The repository's **Codespaces container smoke test** CI job starts this actual
dev-container configuration and runs `npm run check` and `npm run format:check`
inside it, without publishing a container image. Check the job result for the
commit you use. This verifies the container setup and Linux checks, not GitHub's
browser editor, your account quota, extensions, or the interactive Windows CAD
flow. A hosted Codespace itself is not created automatically by this repository.

References: [GitHub's Node.js Codespaces setup](https://docs.github.com/en/codespaces/setting-up-your-project-for-codespaces/adding-a-dev-container-configuration/setting-up-your-nodejs-project-for-codespaces),
[official Node development images](https://github.com/devcontainers/images/tree/main/src/javascript-node),
and [Dev Containers CI](https://github.com/devcontainers/ci).

### Live Codespace verification — 12 December 2026

A Codespace was created from commit f88466f and opened in its browser editor.
The configured dependency installation completed; Node.js reported 24.22.3.
`npm run check` exited 0 with 92 passed, zero failed, and three Windows-only
skips. `npm run format:check` passed. The source checkout remained clean and
matched origin/master. The Codespace was stopped after testing and retained for
reopening. No local SOLIDWORKS session, CAD models, or Windows approval data were
connected to it. Account-specific usage limits still apply.
