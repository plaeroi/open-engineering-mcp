# Local Windows launcher

The launcher provides a menu for the existing read-only examples. It sets the
working directory internally, discovers Node.js on PATH, uses its own PowerShell
7 executable for the secure approval relay, and selects local approval storage.
It does not approve requests, start SOLIDWORKS, save CAD documents, or connect to
Codespaces. It does not install dependencies or change permissions.

## Start from any folder

For a checkout at C:\Projects\open-engineering-mcp, paste this line into a regular PowerShell terminal:

```powershell
pwsh -NoProfile -File 'C:\Projects\open-engineering-mcp\scripts\start-local.ps1'
```

For another checkout, replace that absolute path with its scripts/start-local.ps1
path. From a terminal already in the repository, use:

```powershell
pwsh -NoProfile -File ./scripts/start-local.ps1
```

Choose the numbered mode. Conversion requires no engineering application. For
SOLIDWORKS modes, first activate a saved model in one local SOLIDWORKS session
under the same Windows account and elevation level.

Before the command, the review names the saved document and the requested read-only action, for example:

```text
Read-only SOLIDWORKS: read title and type; document "fuselage.SLDPRT".
```

Configuration and units requests show their own read-only action. Unicode and
terminal-control characters in titles are escaped; unusually long titles are
visibly shortened to keep the existing 200-character review limit. A short title
is display context, not a substitute for the document token. The exact title and
token are bound into the request; a mismatch requires a fresh approval.

Keep the first terminal open. Paste the entire fresh approval command printed
by the demo once into a second PowerShell terminal. That command works from any
folder and configures PowerShell automatically. Wait for `ok: true` and
`changed: true`, then press Enter in the first terminal. Do not join two copies
of the command together or use an old demo's command.

The MCP verifier modes print their own self-contained second-terminal command.
For switch verification, change to a different saved model after approval and
before pressing Enter; keep the original model open.

## Modes and prerequisite check

```powershell
pwsh -NoProfile -File ./scripts/start-local.ps1 -CheckOnly
pwsh -NoProfile -File ./scripts/start-local.ps1 -Mode conversion
pwsh -NoProfile -File ./scripts/start-local.ps1 -Mode document
pwsh -NoProfile -File ./scripts/start-local.ps1 -Mode configurations
pwsh -NoProfile -File ./scripts/start-local.ps1 -Mode units
pwsh -NoProfile -File ./scripts/start-local.ps1 -Mode verify
pwsh -NoProfile -File ./scripts/start-local.ps1 -Mode switch
```

`-CheckOnly` resolves tools and checks Node.js 22/24 with built-in SQLite and
installed project dependencies. It starts no runtime and creates no data directory;
it is not a substitute for native permission checks or a real SOLIDWORKS test.
The launcher requires PowerShell 7.2 or later and runs only on Windows.

The default data directory is the LocalDemo folder under LocalAppData's
OpenEngineeringMCP folder. An explicit absolute `-DataDirectory` overrides it;
otherwise an existing OPEN_ENGINEERING_APPROVAL_DATA_DIR setting is honored.
The normal runtime checks directory privacy before enabling approvals. Existing
permissions are not modified by the launcher. Data stays outside the source tree.

The review is also returned by the initial MCP request and by `-Decision get` in the approval CLI. The printed command invokes the `approvals` mode, which only talks to the live
listener. It never writes the security database directly. To inspect or reject
instead, change its final `-Decision approve` to `-Decision get` or
`-Decision reject`. Approval remains tied to the request revision and pinned
listener. Approving an already approved revision does not create another grant.

## Errors and stopping

- Missing Node.js or pwsh: install the supported prerequisite separately.
- Missing dependencies: run `npm ci` from the repository (or use npm's `--prefix`
  option with the checkout path); the launcher will not install automatically.
- `database is locked`: stop the older demo/runtime using that data directory.
  Do not delete ownership or database files to bypass this check.
- Listener stopped, changed, or request expired: start a fresh demo and use its
  new command. Approval requests expire after five minutes.
- Directory privacy failure: use a private local directory you own. Do not put
  approval data in OneDrive or the Git repository.

Stop with Ctrl+C and allow shutdown to finish before starting another runtime
against the same directory. See [local operations](local-operations.md) for
history capacity, backup, and uncertain-outcome reconciliation.
