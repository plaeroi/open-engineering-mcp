#Requires -Version 7.2
param([switch]$SecurityOnly)

$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot '../src/adapters/ipc/WindowsApprovalPipe.cs')
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class ApprovalPipeInfo
{
    [StructLayout(LayoutKind.Sequential)]
    private struct AccessRequest
    {
        public uint DesiredAccess;
        public IntPtr PrincipalSelfSid, ObjectTypeList;
        public uint ObjectTypeListLength;
        public IntPtr OptionalArguments;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AccessReply
    {
        public uint ResultLength;
        public IntPtr GrantedAccessMask, SaclEvaluationResults, Error;
    }

    [DllImport("authz.dll", SetLastError = true)]
    private static extern bool AuthzInitializeResourceManager(uint flags, IntPtr check,
        IntPtr computeGroups, IntPtr freeGroups, IntPtr name, out IntPtr manager);

    [DllImport("authz.dll", SetLastError = true)]
    private static extern bool AuthzInitializeContextFromSid(uint flags, byte[] sid,
        IntPtr manager, IntPtr expiration, long identifier, IntPtr args, out IntPtr context);

    [DllImport("authz.dll", SetLastError = true)]
    private static extern bool AuthzAccessCheck(uint flags, IntPtr context,
        ref AccessRequest request, IntPtr audit, byte[] descriptor, IntPtr optionalDescriptors,
        uint optionalCount, ref AccessReply reply, IntPtr results);

    [DllImport("authz.dll")]
    private static extern bool AuthzFreeContext(IntPtr context);

    [DllImport("authz.dll")]
    private static extern bool AuthzFreeResourceManager(IntPtr manager);

    public static int EvaluateReadWrite(byte[] sid, byte[] descriptor)
    {
        IntPtr manager = IntPtr.Zero;
        IntPtr context = IntPtr.Zero;
        IntPtr result = Marshal.AllocHGlobal(8);
        try
        {
            const uint noAudit = 1;
            const uint skipTokenGroups = 2;
            const uint readAndWriteData = 3;
            if (!AuthzInitializeResourceManager(noAudit, IntPtr.Zero, IntPtr.Zero,
                IntPtr.Zero, IntPtr.Zero, out manager))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!AuthzInitializeContextFromSid(skipTokenGroups, sid, manager, IntPtr.Zero,
                0, IntPtr.Zero, out context))
                throw new Win32Exception(Marshal.GetLastWin32Error());

            var request = new AccessRequest { DesiredAccess = readAndWriteData };
            var reply = new AccessReply {
                ResultLength = 1, GrantedAccessMask = result, Error = IntPtr.Add(result, 4)
            };
            if (!AuthzAccessCheck(0, context, ref request, IntPtr.Zero, descriptor, IntPtr.Zero,
                0, ref reply, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return Marshal.ReadInt32(reply.Error);
        }
        finally
        {
            if (context != IntPtr.Zero) AuthzFreeContext(context);
            if (manager != IntPtr.Zero) AuthzFreeResourceManager(manager);
            Marshal.FreeHGlobal(result);
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetNamedPipeInfo(SafePipeHandle pipe, out uint flags,
        out uint outputBytes, out uint inputBytes, out uint maxInstances);
}
"@
$name = 'open-engineering-mcp-test-' + [Guid]::NewGuid().ToString('N')
$server = [OpenEngineeringMcp.WindowsApprovalPipe]::Create($name)
try {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $allowed = @('S-1-5-18', $identity.User.Value) | Select-Object -Unique | Sort-Object
    } finally {
        $identity.Dispose()
    }

    $descriptor = [System.IO.Pipes.PipesAclExtensions]::GetAccessControl($server)
    $rules = $descriptor.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    $actual = @($rules | ForEach-Object {
        if ($_.IsInherited -or $_.AccessControlType -ne 'Allow' -or [int]$_.PipeAccessRights -ne 0x001f01ff) {
            throw 'Unexpected access rule.'
        }
        $_.IdentityReference.Value
    } | Sort-Object)
    if (!$descriptor.AreAccessRulesProtected -or ($allowed -join ',') -cne ($actual -join ',')) {
        throw 'Unexpected pipe DACL.'
    }

    $binaryDescriptor = $descriptor.GetSecurityDescriptorBinaryForm()
    $accessChecks = @($allowed | ForEach-Object { @{ Sid = $_; Expected = 0 } })
    $accessChecks += @{ Sid = 'S-1-5-21-2876501981-1846705123-2840651274-39999'; Expected = 5 }
    foreach ($check in $accessChecks) {
        $sid = [System.Security.Principal.SecurityIdentifier]::new($check.Sid)
        $bytes = [byte[]]::new($sid.BinaryLength)
        $sid.GetBinaryForm($bytes, 0)
        if ([ApprovalPipeInfo]::EvaluateReadWrite($bytes, $binaryDescriptor) -ne $check.Expected) {
            throw 'Windows returned an unexpected access decision for the live pipe descriptor.'
        }
    }

    [uint32]$flags = 0
    [uint32]$outputBytes = 0
    [uint32]$inputBytes = 0
    [uint32]$instances = 0
    if (![ApprovalPipeInfo]::GetNamedPipeInfo($server.SafePipeHandle, [ref]$flags,
        [ref]$outputBytes, [ref]$inputBytes, [ref]$instances)) {
        throw 'Windows could not report the approval pipe flags.'
    }
    if (($flags -band 0x09) -ne 0x09 -or $instances -ne 1) {
        throw 'Windows did not report a single-instance server pipe with remote-client rejection.'
    }

    $collisionRejected = $false
    try {
        $collision = [OpenEngineeringMcp.WindowsApprovalPipe]::Create($name)
        $collision.Dispose()
    } catch {
        if ($_.Exception.InnerException -isnot [System.ComponentModel.Win32Exception] -or
            $_.Exception.InnerException.NativeErrorCode -notin @(5, 231)) { throw }
        $collisionRejected = $true
    }
    if (!$collisionRejected) { throw 'Competing pipe unexpectedly opened.' }

    if ($SecurityOnly) {
        'Windows approval pipe DACL, Windows SID access checks, first-instance guard, and remote rejection flag passed.'
        return
    }

    $connect = $server.WaitForConnectionAsync()
    $client = [System.IO.Pipes.NamedPipeClientStream]::new('.', $name, [System.IO.Pipes.PipeDirection]::InOut)
    try {
        $client.Connect(2000)
        if (!$connect.Wait(2000)) { throw 'Local connection timed out.' }
        $client.WriteByte(42)
        $buffer = [byte[]]::new(1)
        $read = $server.ReadAsync($buffer, 0, 1)
        if (!$read.Wait(2000) -or $read.Result -ne 1 -or $buffer[0] -ne 42) {
            throw 'Pipe round trip failed.'
        }
    } finally {
        $client.Dispose()
    }
} finally {
    $server.Dispose()
}
'Windows approval pipe DACL, Windows SID access checks, first-instance guard, remote rejection flag, and local IO passed.'
