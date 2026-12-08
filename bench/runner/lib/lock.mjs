// One run at a time per shared resource (a case's compose project, Race The Web's
// fixed API port): a second run would tear down, or send its races through, the first
// one's. The lock is a file holding the owner's pid; a lock whose owner is gone (a run
// killed by Ctrl+C or low memory) is taken over.
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

export function lock(name) {
  const file = path.join(os.tmpdir(), `whitevine-${name.replace(/[^\w.-]+/g, "_")}.lock`);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let owner;
      try {
        owner = Number(readFileSync(file, "utf8"));
      } catch {
        continue; // released in between
      }
      if (!owner || alive(owner)) {
        throw new Error(`another run (pid ${owner || "?"}) holds ${name}; run one case at a time (lock file ${file})`);
      }
      rmSync(file, { force: true });
      continue;
    }
    const release = () => {
      try {
        if (readFileSync(file, "utf8") === String(process.pid)) rmSync(file);
      } catch {
        // already gone
      }
    };
    process.on("exit", release);
    return () => {
      process.off("exit", release);
      release();
    };
  }
  throw new Error(`could not take the lock for ${name}`);
}
