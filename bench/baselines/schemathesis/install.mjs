// Makes sure the pinned Schemathesis image is available. The image is addressed by
// digest, so Docker checks the content against the pin when it pulls; a different
// image under the same tag can't be run by mistake.
//
//   node bench/baselines/schemathesis/install.mjs
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tool = JSON.parse(readFileSync(path.join(import.meta.dirname, "tool.json"), "utf8"));
export const reference = `${tool.image}@${tool.digest}`;

// Returns the image reference to run.
export function ensureInstalled() {
  try {
    execFileSync("docker", ["image", "inspect", reference], { stdio: "ignore" });
  } catch {
    execFileSync("docker", ["pull", "--quiet", reference], { stdio: ["ignore", "ignore", "inherit"] });
  }
  return reference;
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  console.log(ensureInstalled());
}
