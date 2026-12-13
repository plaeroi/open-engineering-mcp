#Requires -Version 7.2
[CmdletBinding()]
param(
    [ValidateSet('menu', 'conversion', 'document', 'configurations', 'units', 'verify', 'switch', 'approvals')]
    [string]$Mode = 'menu',
    [string]$DataDirectory,
    [switch]$CheckOnly,
    [string]$ListenerName,
    [string]$ListenerPin,
    [string]$ApprovalId,
    [ValidateRange(0, 2147483647)]
    [int]$Revision = 0,
    [ValidateSet('get', 'approve', 'reject')]
    [string]$Decision = 'get'
)

$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'This launcher is for local Windows. Use docs/codespaces.md for Linux.' }
$repository = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$nodePath = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$powerShellPath = Join-Path $PSHOME 'pwsh.exe'
if (!(Test-Path -LiteralPath $powerShellPath -PathType Leaf)) { throw 'Run this launcher with PowerShell 7 (pwsh).' }
if (!(Test-Path -LiteralPath (Join-Path $repository 'node_modules/tsx/package.json') -PathType Leaf)) {
    throw "Dependencies are missing. Run npm --prefix '$repository' ci first."
}

Push-Location -LiteralPath $repository
try {
    & $nodePath --input-type=module -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (!((major === 22 && minor >= 14) || major === 24) || !process.getBuiltinModule?.("node:sqlite")) { console.error("Use Node.js 22.14+ or 24 with built-in SQLite."); process.exit(1); }'
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $env:OPEN_ENGINEERING_APPROVAL_PWSH = $powerShellPath

    if ($CheckOnly) {
        Write-Output "Repository: $repository"
        Write-Output "PowerShell: $powerShellPath"
        Write-Output "Node: $nodePath"
        Write-Output 'Prerequisites passed. No runtime started or data directory created.'
        exit 0
    }

    if ($Mode -eq 'menu') {
        Write-Host 'Open Engineering MCP - local read-only demos'
        Write-Host '1  Conversion example (1250 mm to metres)'
        Write-Host '2  SOLIDWORKS active saved document title/type'
        Write-Host '3  SOLIDWORKS part configurations'
        Write-Host '4  SOLIDWORKS part length units'
        Write-Host '5  Verify all three SOLIDWORKS MCP checks'
        Write-Host '6  Verify document-switch rejection'
        Write-Host '0  Exit'
        $selection = Read-Host 'Choose one'
        $choices = @{ '1' = 'conversion'; '2' = 'document'; '3' = 'configurations'; '4' = 'units'; '5' = 'verify'; '6' = 'switch' }
        if ($selection -eq '0') { exit 0 }
        if (!$choices.ContainsKey($selection)) { throw 'Choose a listed number and restart the launcher.' }
        $Mode = $choices[$selection]
    }

    if ($Mode -eq 'approvals') {
        if (!$ListenerName -or !$ListenerPin -or !$ApprovalId) {
            throw 'Use the complete fresh approval command printed by the waiting demo.'
        }
        & $nodePath --import tsx src/approval-cli.ts $ListenerName $ListenerPin $Decision $ApprovalId @(
            if ($Decision -ne 'get') { [string]$Revision }
        )
        exit $LASTEXITCODE
    }

    $chosenDirectory = if ($DataDirectory) { $DataDirectory } elseif ($env:OPEN_ENGINEERING_APPROVAL_DATA_DIR) {
        $env:OPEN_ENGINEERING_APPROVAL_DATA_DIR
    } else {
        Join-Path $env:LOCALAPPDATA 'OpenEngineeringMCP/LocalDemo'
    }
    if ($chosenDirectory -notmatch '^[a-zA-Z]:[\\/]' -or ![System.IO.Path]::IsPathFullyQualified($chosenDirectory)) { throw 'The approval data directory must be an absolute local path.' }
    if (!(Test-Path -LiteralPath $chosenDirectory)) {
        New-Item -ItemType Directory -Path $chosenDirectory | Out-Null
    }
    $env:OPEN_ENGINEERING_APPROVAL_DATA_DIR = $chosenDirectory
    Write-Host "Approval data: $chosenDirectory"
    Write-Host 'Keep this terminal open. Each request needs a separate approval.'

    $entry = if ($Mode -in @('verify', 'switch')) { 'scripts/verify-solidworks-mcp.ts' } else { 'src/approval-demo.ts' }
    $demoArgs = @(switch ($Mode) {
        'conversion' { @('1250') }
        'document' { @('--solidworks-active') }
        'configurations' { @('--solidworks-part') }
        'units' { @('--solidworks-units') }
        'verify' { @() }
        'switch' { @('--document-switch') }
    })
    & $nodePath --import tsx $entry @demoArgs
    $resultCode = $LASTEXITCODE
    if ($resultCode -ne 0) {
        Write-Warning 'If the database is locked, close the older runtime using this data directory. Do not delete database or lock files.'
    }
    exit $resultCode
} finally {
    Pop-Location
}
