using System;
using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace OpenEngineeringMcp
{
    public static class WindowsApprovalPipe
    {
        private const uint Duplex = 0x00000003;
        private const uint FirstPipeInstance = 0x00080000;
        private const uint Overlapped = 0x40000000;
        private const uint RejectRemoteClients = 0x00000008;
        private const uint BufferBytes = 16384;

        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityAttributes
        {
            public int Length;
            public IntPtr Descriptor;
            public int InheritHandle;
        }

        [DllImport("advapi32.dll", EntryPoint = "ConvertStringSecurityDescriptorToSecurityDescriptorW",
            CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool ConvertDescriptor(string sddl, uint revision,
            out IntPtr descriptor, IntPtr descriptorBytes);

        [DllImport("kernel32.dll", EntryPoint = "CreateNamedPipeW", CharSet = CharSet.Unicode,
            SetLastError = true)]
        private static extern SafePipeHandle CreateNamedPipe(string name, uint openMode,
            uint pipeMode, uint maxInstances, uint outputBytes, uint inputBytes, uint timeout,
            ref SecurityAttributes attributes);

        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr memory);

        public static NamedPipeServerStream Create(string name)
        {
            if (name == null || !Regex.IsMatch(name, @"\Aopen-engineering-mcp-[a-z0-9-]{1,64}\z"))
                throw new ArgumentException("Invalid approval pipe name.", "name");

            string sid;
            using (var identity = WindowsIdentity.GetCurrent())
            {
                if (identity.User == null)
                    throw new InvalidOperationException("The server Windows SID is unavailable.");
                sid = identity.User.Value;
            }

            // A protected DACL with explicit allow entries for LocalSystem and this account.
            var descriptorText = "D:P(A;;0x001f01ff;;;SY)";
            if (!String.Equals(sid, "S-1-5-18", StringComparison.Ordinal))
                descriptorText += "(A;;0x001f01ff;;;" + sid + ")";

            IntPtr descriptor;
            if (!ConvertDescriptor(descriptorText, 1, out descriptor, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());

            try
            {
                var attributes = new SecurityAttributes {
                    Length = Marshal.SizeOf(typeof(SecurityAttributes)),
                    Descriptor = descriptor,
                    InheritHandle = 0
                };
                var handle = CreateNamedPipe(@"\\.\pipe\" + name,
                    Duplex | FirstPipeInstance | Overlapped, RejectRemoteClients,
                    1, BufferBytes, BufferBytes, 0, ref attributes);
                if (handle.IsInvalid)
                {
                    int error = Marshal.GetLastWin32Error();
                    handle.Dispose();
                    throw new Win32Exception(error);
                }

                try
                {
                    return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
                }
                catch
                {
                    handle.Dispose();
                    throw;
                }
            }
            finally
            {
                LocalFree(descriptor);
            }
        }
    }
}
