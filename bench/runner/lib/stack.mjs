import { execFileSync } from "node:child_process";

// Thin wrapper over `docker compose` for one case's stack.
export function stack({ dir, versionEnv, portEnv, port }) {
  const env = { ...process.env, [portEnv]: String(port) };

  const compose = (args, extraEnv = {}) =>
    execFileSync("docker", ["compose", ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"], // compose progress goes to stderr; a failure still carries it in the error
      env: { ...env, ...extraEnv },
      maxBuffer: 64 * 1024 * 1024,
    });

  return {
    base: `http://localhost:${port}`,

    down: () => {
      try {
        compose(["down", "-v"], {});
      } catch {
        // nothing to remove
      }
    },

    async up(version, healthPath, timeoutSeconds = 240) {
      const extra = { [versionEnv]: version };
      try {
        compose(["down", "-v"], extra);
      } catch {
        // nothing to remove
      }
      compose(["up", "-d", "--build", "--quiet-pull"], extra);
      const deadline = Date.now() + timeoutSeconds * 1000;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://localhost:${port}${healthPath}`, { redirect: "manual" });
          if (res.status === 200) return;
        } catch {
          // not listening yet
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      let logs = "";
      try {
        logs = compose(["logs", "--tail", "40", "app"], extra);
      } catch {
        // keep the original error
      }
      throw new Error(`${version} did not answer ${healthPath} within ${timeoutSeconds}s\n${logs}`);
    },

    // Runs a command in a service and returns stdout.
    exec: (service, command, user) =>
      compose(["exec", "-T", ...(user ? ["-u", user] : []), service, ...command]),
  };
}
