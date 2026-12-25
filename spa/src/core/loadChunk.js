// A part of the app that is loaded when it is first needed.

let asked = 0;
const importFrom = (address) => import(/* @vite-ignore */ address);

/** Load it with `load`, a dynamic import. A browser remembers that a file
 *  failed to arrive and refuses it until the page is reloaded, so a Retry would
 *  never ask again. The error names the file, and a new query on it is a file
 *  the browser has not given up on. */
export async function loadChunk(load, loadFrom = importFrom) {
  try {
    return await load();
  } catch (error) {
    const address = /https?:\S+\.js\b/.exec(error.message)?.[0];
    if (!address) throw error;
    asked += 1;
    return loadFrom(`${address}?again=${asked}`);
  }
}
