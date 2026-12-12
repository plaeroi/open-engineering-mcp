#Requires -Version 7.2
param(
    [Parameter(Mandatory)][string]$Name,
    [Parameter(Mandatory)][int]$OwnerProcessId
)
$ErrorActionPreference = 'Stop'
Add-Type -Path @(
    (Join-Path $PSScriptRoot 'WindowsApprovalPipe.cs'),
    (Join-Path $PSScriptRoot 'ApprovalPipeRelay.cs')
)
$owner = [System.Diagnostics.Process]::GetProcessById($OwnerProcessId)
$stop = [System.Threading.CancellationTokenSource]::new()
try {
    $ownerExit = $owner.WaitForExitAsync()
    $relay = [OpenEngineeringMcp.ApprovalPipeRelay]::RunAsync($Name, $stop.Token)
    if (!$relay.IsCompleted) {
        $process = [System.Diagnostics.Process]::GetCurrentProcess()
        try {
            [Console]::Error.WriteLine('APPROVAL_LISTENER ' + $process.StartTime.ToUniversalTime().Ticks)
        } finally {
            $process.Dispose()
        }
    }
    [void][System.Threading.Tasks.Task]::WhenAny($relay, $ownerExit).GetAwaiter().GetResult()
    if (!$ownerExit.IsCompleted) { [void]$relay.GetAwaiter().GetResult() }
} finally {
    $stop.Cancel()
    $stop.Dispose()
    $owner.Dispose()
}
