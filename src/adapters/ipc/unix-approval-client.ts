import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname } from "node:path";

export async function requestUnixApproval(
  path: string,
  pin: string,
  message: object,
): Promise<unknown> {
  const parent = await lstat(dirname(path));
  const socketInfo = await lstat(path);
  if (
    !process.getuid ||
    !parent.isDirectory() ||
    parent.uid !== process.getuid() ||
    parent.mode & 0o077 ||
    !socketInfo.isSocket() ||
    socketInfo.uid !== process.getuid() ||
    socketInfo.mode & 0o077 ||
    pin !== socketInfo.dev + ":" + socketInfo.ino
  ) {
    throw new Error("The Unix approval endpoint is not trusted.");
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const timer = setTimeout(() => socket.destroy(new Error("Approval request timed out.")), 3_000);
    const bytes = Buffer.alloc(16 * 1024 + 4);
    let used = 0;
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new Error("Approval socket closed."));
    });
    socket.on("error", reject);
    socket.on("connect", () => {
      const payload = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(payload.length);
      socket.write(Buffer.concat([header, payload]));
    });
    socket.on("data", (chunk: Buffer) => {
      if (chunk.length + used > bytes.length)
        return socket.destroy(new Error("Oversized response."));
      used += chunk.copy(bytes, used);
      if (used < 4) return;
      const size = bytes.readUInt32LE();
      if (!size || size > 16 * 1024 || used > size + 4)
        return socket.destroy(new Error("Invalid response."));
      if (used !== size + 4) return;
      try {
        resolve(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(4, used))),
        );
      } catch (error) {
        reject(error);
      }
      socket.destroy();
    });
  });
}
