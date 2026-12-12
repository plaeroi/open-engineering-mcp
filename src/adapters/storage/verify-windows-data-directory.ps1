#Requires -Version 7.2
param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $allowed = @($identity.User.Value, 'S-1-5-18', 'S-1-5-32-544')
    $root = Get-Item -LiteralPath $Directory -Force
    if (!$root.PSIsContainer -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The security data directory must be an ordinary local directory.'
    }
    $targets = @($root) + @(Get-ChildItem -LiteralPath $root.FullName -Force)
    foreach ($target in $targets) {
        if ($target.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point.' }
        $acl = Get-Acl -LiteralPath $target.FullName
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed) {
            throw 'The security data owner is not trusted.'
        }
        foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) {
                throw 'Security data is accessible outside the current user, SYSTEM, and administrators.'
            }
        }
    }
} finally { $identity.Dispose() }
