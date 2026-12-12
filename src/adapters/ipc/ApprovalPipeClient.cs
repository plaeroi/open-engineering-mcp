using System;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace OpenEngineeringMcp
{
    public static class ApprovalPipeClient
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);

        public static async Task<int> RunAsync(string name, int expectedPid, long expectedStartTicks)
        {
            Process expected;
            try
            {
                expected = Process.GetProcessById(expectedPid);
            }
            catch (ArgumentException)
            {
                return 77;
            }

            using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(4)))
            using (expected)
            using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut,
                PipeOptions.Asynchronous, TokenImpersonationLevel.Identification))
            {
                // Keep a handle to the pinned process from before connecting until the exchange ends.
                if (expected.Handle == IntPtr.Zero ||
                    expected.StartTime.ToUniversalTime().Ticks != expectedStartTicks)
                    return 77;
                try
                {
                    await pipe.ConnectAsync(1_000, timeout.Token).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    return 75;
                }

                uint actualPid;
                if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out actualPid) ||
                    actualPid != (uint)expectedPid || expected.HasExited)
                    return 77;

                var request = await ApprovalPipeRelay.ReadFrame(Console.OpenStandardInput(), timeout.Token)
                    .ConfigureAwait(false);
                await ApprovalPipeRelay.WriteFrame(pipe, request, timeout.Token).ConfigureAwait(false);
                var response = await ApprovalPipeRelay.ReadFrame(pipe, timeout.Token).ConfigureAwait(false);
                await ApprovalPipeRelay.WriteFrame(Console.OpenStandardOutput(), response, timeout.Token)
                    .ConfigureAwait(false);
                return 0;
            }
        }
    }
}
