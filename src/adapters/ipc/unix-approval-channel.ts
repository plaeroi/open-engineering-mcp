import { chmod, lstat, mkdtemp, realpath, rmdir, unlink } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { ApprovalService } from "../../core/approval/approval-service.js";
import { serveApprovalFrames } from "./windows-approval-channel.js";

/** The trusted owner supplies a private local directory, outside shared or synced storage. */
export async function startUnixApprovalChannel(directory: string, service: ApprovalService) {
  if (process.platform !== "linux" || !process.getuid) throw new Error("Linux is required.");
  const root = await realpath(directory);
  const metadata = await lstat(root);
  if (
    !metadata.isDirectory() ||
    metadata.uid !== process.getuid() ||
    (metadata.mode & 0o077) !== 0
  ) {
    throw new Error("The approval directory must be owned by the current user with mode 0700.");
  }
  const privateDirectory = await mkdtemp(join(root, "approval-"));
  await chmod(privateDirectory, 0o700);
  const path = join(privateDirectory, "ipc");
  if (Buffer.byteLength(path) > 100) {
    await rmdir(privateDirectory);
    throw new Error("The approval socket path is too long.");
  }

  const clients = new Set<Socket>();
  const handlers = new Set<Promise<void>>();
  let lastConnection = 0;
  let closing: Promise<void> | undefined;
  const server = createServer((socket) => {
    const now = performance.now();
    if (closing || clients.size >= 8 || now - lastConnection < 25) {
      socket.destroy();
      return;
    }
    lastConnection = now;
    clients.add(socket);
    socket.setTimeout(3_000, () => socket.destroy());
    socket.on("error", () => {});
    socket.once("close", () => clients.delete(socket));
    const work = serveApprovalFrames(socket, socket, service)
      .catch(() => {})
      .finally(() => {
        socket.destroy();
        handlers.delete(work);
      });
    handlers.add(work);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    await chmod(path, 0o600);
  } catch (error) {
    server.close();
    await unlink(path).catch(() => {});
    await rmdir(privateDirectory);
    throw error;
  }

  const identity = await lstat(path);
  const done = new Promise<void>((resolve, reject) => {
    server.once("close", resolve);
    server.once("error", reject);
  });
  void done.catch(() => {});
  return {
    path,
    pin: identity.dev + ":" + identity.ino,
    done,
    close() {
      return (closing ??= (async () => {
        const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
        for (const socket of clients) socket.destroy();
        await Promise.all([...handlers]);
        await stopped;
        const remaining = await lstat(path).catch(() => undefined);
        if (remaining) {
          if (
            !remaining.isSocket() ||
            remaining.ino !== identity.ino ||
            remaining.dev !== identity.dev
          ) {
            throw new Error("The approval socket was replaced. Cleanup refused.");
          }
          await unlink(path);
        }
        await rmdir(privateDirectory);
      })());
    },
  };
}
