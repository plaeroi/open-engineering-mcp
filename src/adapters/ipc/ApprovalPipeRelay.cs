using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace OpenEngineeringMcp
{
    public static class ApprovalPipeRelay
    {
        private const int MaxFrameBytes = 16 * 1024;

        public static async Task RunAsync(string name, CancellationToken stopping)
        {
            using (var pipe = WindowsApprovalPipe.Create(name))
            {
                var input = System.Console.OpenStandardInput();
                var output = System.Console.OpenStandardOutput();
                while (!stopping.IsCancellationRequested)
                {
                    await pipe.WaitForConnectionAsync(stopping).ConfigureAwait(false);
                    try
                    {
                        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(stopping))
                        {
                            timeout.CancelAfter(System.TimeSpan.FromSeconds(3));
                            byte[] request;
                            try
                            {
                                request = await ReadFrame(pipe, timeout.Token).ConfigureAwait(false);
                            }
                            catch (IOException) { continue; }
                            catch (OperationCanceledException) when (!stopping.IsCancellationRequested) { continue; }

                            // Once a request reaches the owner, a failed parent exchange must
                            // terminate the relay to avoid pairing a response with another client.
                            await WriteFrame(output, request, timeout.Token).ConfigureAwait(false);
                            var response = await ReadFrame(input, timeout.Token).ConfigureAwait(false);
                            try
                            {
                                await WriteFrame(pipe, response, timeout.Token).ConfigureAwait(false);
                                // DisconnectNamedPipe can discard unread bytes. The one-request
                                // client closes after reading the complete frame. Keep the pipe
                                // open until then, within the same bounded connection timeout.
                                var unexpectedInput = new byte[1];
                                await pipe.ReadAsync(unexpectedInput, 0, 1, timeout.Token)
                                    .ConfigureAwait(false);
                            }
                            catch (IOException) { }
                            catch (OperationCanceledException) when (!stopping.IsCancellationRequested) { }
                        }
                    }
                    finally
                    {
                        pipe.Disconnect();
                        await Task.Delay(25, stopping).ConfigureAwait(false);
                    }
                }
            }
        }

        internal static async Task<byte[]> ReadFrame(Stream stream, CancellationToken token)
        {
            var header = new byte[4];
            await ReadExactly(stream, header, token).ConfigureAwait(false);
            var length = header[0] | (header[1] << 8) | (header[2] << 16) | (header[3] << 24);
            if (length < 1 || length > MaxFrameBytes) throw new IOException("Invalid approval frame.");
            var bytes = new byte[length];
            await ReadExactly(stream, bytes, token).ConfigureAwait(false);
            return bytes;
        }

        private static async Task ReadExactly(Stream stream, byte[] bytes, CancellationToken token)
        {
            int offset = 0;
            while (offset < bytes.Length)
            {
                int count = await stream.ReadAsync(bytes, offset, bytes.Length - offset, token).ConfigureAwait(false);
                if (count == 0) throw new EndOfStreamException();
                offset += count;
            }
        }

        internal static async Task WriteFrame(Stream stream, byte[] bytes, CancellationToken token)
        {
            var header = new byte[] { (byte)bytes.Length, (byte)(bytes.Length >> 8), 0, 0 };
            await stream.WriteAsync(header, 0, header.Length, token).ConfigureAwait(false);
            await stream.WriteAsync(bytes, 0, bytes.Length, token).ConfigureAwait(false);
            await stream.FlushAsync(token).ConfigureAwait(false);
        }
    }
}
