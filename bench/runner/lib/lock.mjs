// One run at a time per shared resource (a case's compose project, Race The Web's
// fixed API port): a second run would tear down, or send its races through, the first
// one's. The lock is a listening port picked from the name. The system frees it when
// the process ends, however it ends, so there is never a stale lock to clean up.
import { createHash } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";

// Below the ranges Windows, macOS and Linux normally hand out for outgoing connections.
const FIRST_PORT = 22_000;
const portOf = (name) => FIRST_PORT + (createHash("sha256").update(name).digest().readUInt32BE() % 1000);

// Compose goes by its project name, which COMPOSE_PROJECT_NAME overrides.
export const stackLock = (dir) => `stack-${process.env.COMPOSE_PROJECT_NAME || path.basename(dir)}`;

export async function lock(name) {
  const server = net.createServer((socket) => socket.destroy());
  const port = portOf(name);
  server.listen({ port, host: "127.0.0.1", exclusive: true });
  try {
    await once(server, "listening");
  } catch (err) {
    if (err.code !== "EADDRINUSE") throw err;
    throw new Error(`another run holds ${name}; run one case at a time (lock port 127.0.0.1:${port})`);
  }
  server.unref();
  return () => new Promise((resolve) => server.close(resolve));
}
