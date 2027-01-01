// One import per feature, shared by the idle pass and anyone opening it.
// Only the import is retried. A caller may be about to send a mutation.
const warm = [];
const importFrom = address => import(/* @vite-ignore */ address);
let attempt = 0;

export class ChunkUnavailable extends Error {
  constructor(cause) {
    super("Build was updated. Reload to continue.", { cause });
  }
}

// Vite skips styles already linked from the head, even if they failed. Remove
// only the failed link so the next call waits for the replacement again.
function forgetFailedStyle(error) {
  const prefix = "Unable to preload CSS for ";
  if (!error?.message?.startsWith(prefix)) return false;
  const href = error.message.slice(prefix.length);
  const links = document.head.querySelectorAll('link[rel="stylesheet"]');
  for (const link of links) if (link.href === href) link.remove();
  return true;
}

// Safari caches failed imports but omits the URL from its error. Use Vite's
// script preload there. Never try an arbitrary URL from an exception or
// re-evaluate a similarly named module from the initial shell.
function retryAddress(name, error) {
  if (typeof document === "undefined") return null;
  const failed = /https?:\S+\.js\b/.exec(error?.message)?.[0];
  const root = new URL("/app/static/assets/", location.href).href + name + "-";
  const matches = href => href.startsWith(root) && /^[\w-]+\.js$/.test(href.slice(root.length));
  if (failed && matches(failed)) return failed;
  const scripts = document.head.querySelectorAll('link[rel="modulepreload"]');
  return [...scripts].find(link => matches(link.href) && (link.as === "script" || !link.hasAttribute("crossorigin")))?.href;
}

async function loadChunk(name, load, loadFrom) {
  try {
    return await load();
  } catch (error) {
    const address = forgetFailedStyle(error) ? null : retryAddress(name, error);
    await new Promise(resolve => setTimeout(resolve, 500));
    try {
      return await (address ? loadFrom(`${address}?again=${++attempt}`) : load());
    } catch (failure) {
      forgetFailedStyle(failure);
      throw new ChunkUnavailable(failure);
    }
  }
}

function offerReload(error) {
  const banner = globalThis.document?.getElementById("verbar");
  if (banner) {
    banner.querySelector("span").textContent = error.message;
    banner.setAttribute("role", "alert");
    banner.hidden = false;
  }
  throw error;
}

/** Define at module scope. Only large libraries stay on demand. A failed
 * background attempt is silent unless a caller joined it. */
export function defineChunk(name, load, { onDemand = false, loadFrom = importFrom } = {}) {
  let pending;
  const get = () => pending ??= loadChunk(name, load, loadFrom).catch(error => {
    pending = null;
    throw error;
  });
  if (!onDemand) warm.push(get);
  return () => get().catch(offerReload);
}

/** Called once after boot, never on focus or reconnect. */
export function warmChunksWhenIdle() {
  const run = () => Promise.allSettled(warm.splice(0).map(get => get()));
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 5000 });
  else setTimeout(run, 1500);
}
