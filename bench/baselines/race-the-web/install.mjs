// Downloads the pinned Race The Web release into bench/tools (git-ignored) and
// checks its SHA-256 against tool.json before the file is written, so a binary
// that doesn't match the pin is never run.
//
//   node bench/baselines/race-the-web/install.mjs
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = import.meta.dirname;
const tool = JSON.parse(readFileSync(path.join(here, "tool.json"), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Returns the path of the verified executable, downloading it if needed.
export async function ensureInstalled() {
  const platform = `${process.platform}-${process.arch}`;
  const asset = tool.assets[platform];
  if (!asset) {
    throw new Error(`no pinned Race The Web build for ${platform}; pinned: ${Object.keys(tool.assets).join(", ")}`);
  }

  const dir = path.resolve(here, "../../tools/race-the-web", tool.version);
  const file = path.join(dir, asset.file);
  if (existsSync(file) && sha256(readFileSync(file)) === asset.sha256) return file;

  const res = await fetch(`${tool.releaseUrl}/${asset.file}`, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`downloading ${asset.file} failed: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = sha256(bytes);
  if (got !== asset.sha256) {
    throw new Error(`checksum mismatch for ${asset.file}: pinned ${asset.sha256}, downloaded ${got}`);
  }

  mkdirSync(dir, { recursive: true });
  writeFileSync(file, bytes);
  chmodSync(file, 0o755);
  return file;
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  console.log(await ensureInstalled());
}
