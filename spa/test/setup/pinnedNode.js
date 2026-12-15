import { readFileSync } from "node:fs";

const NVMRC = new URL("../../.nvmrc", import.meta.url);

/** One line saying why this Node may not run the suite, or null when it is
 *  the one spa/.nvmrc pins. The pin is exact because CI's is. */
export function pinnedNodeRefusal(running = process.versions.node, nvmrc = readFileSync(NVMRC, "utf8")) {
  const pinned = nvmrc.trim().replace(/^v/, "");
  return running === pinned ? null : `SPA tests run on Node ${pinned} (spa/.nvmrc); this is Node ${running}.`;
}

/** End the run before any file is collected when the Node is not the pinned
 *  one: a suite that passes on another Node is not evidence about this one. */
export function refuseUnpinnedNode() {
  const refusal = pinnedNodeRefusal();
  if (!refusal) return;
  console.error(refusal);
  process.exit(1);
}
