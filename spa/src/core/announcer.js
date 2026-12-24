// Say something once to a screen reader, whatever is on the page. The region
// outlives every view, so a repaint or a second panel never repeats it.

const SETTLE_MS = 100; // a region has to stand before its words are heard

let region = null;

function standRegion() {
  if (region?.isConnected) return region;
  region = document.createElement("div");
  region.className = "sr-only";
  region.setAttribute("role", "status");
  document.body.append(region);
  return region;
}

/** Emptied first, so the same words are heard again when they are said again. */
export function announce(words) {
  const standing = standRegion();
  standing.textContent = "";
  setTimeout(() => { standing.textContent = words; }, SETTLE_MS);
}
