// What a result file records about the machine and the code it was measured on.
import { execFileSync } from "node:child_process";
import os from "node:os";

const sh = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", cwd: import.meta.dirname }).trim();
  } catch {
    return null;
  }
};

export function environment() {
  return {
    date: new Date().toISOString(),
    node: process.version,
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    cpus: os.cpus().length,
    memoryGB: Math.round(os.totalmem() / 2 ** 30),
    docker: sh("docker", ["version", "--format", "{{.Server.Version}}"]),
    commit: sh("git", ["rev-parse", "HEAD"]),
    // changes to the measured code only; result files written by earlier runs don't count
    dirty: Boolean(sh("git", ["status", "--porcelain", "--", "../..", ":(exclude)../../results"])),
  };
}
