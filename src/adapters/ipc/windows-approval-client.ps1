#Requires -Version 7.2
param(
    [Parameter(Mandatory)][string]$Name,
    [Parameter(Mandatory)][int]$ExpectedProcessId,
    [Parameter(Mandatory)][long]$ExpectedStartTicks
)
$ErrorActionPreference = 'Stop'
if ($Name -cnotmatch '\Aopen-engineering-mcp-[a-z0-9-]{1,64}\z') { throw 'Invalid pipe name.' }
Add-Type -Path @(
    (Join-Path $PSScriptRoot 'WindowsApprovalPipe.cs'),
    (Join-Path $PSScriptRoot 'ApprovalPipeRelay.cs'),
    (Join-Path $PSScriptRoot 'ApprovalPipeClient.cs')
)
exit [OpenEngineeringMcp.ApprovalPipeClient]::RunAsync($Name, $ExpectedProcessId, $ExpectedStartTicks).GetAwaiter().GetResult()
