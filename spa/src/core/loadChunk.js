// A part of the app that is loaded when it is first needed, and can be asked
// for again after it failed to arrive.
//
// Safari, and Chromium until some version after 133, remember that a script
// failed and refuse it until the page is reloaded, so asking again takes a new
// address. That works for the part's own file and not for one it imports: a
// part should import only files the app has already loaded.

let asked = 0;
const importFrom = (address) => import(/* @vite-ignore */ address);

/** What the build put in the page's head for the part called `name`. */
const linksTo = (name, rel) => [...document.head.querySelectorAll(`link[rel="${rel}"]`)]
  .filter(({ href }) => new URL(href).pathname.split("/").pop().startsWith(`${name}-`));

/** Mark the styles that never arrived, which the build's own error names. The
 *  build asks for a file once, and after that opens the part without it. */
function markFailedStyles(name, error) {
  const failed = linksTo(name, "stylesheet").filter(({ href }) => error.message.endsWith(href));
  failed.forEach((link) => { link.dataset.failed = ""; });
  return failed.length > 0;
}

/** Ask again for the styles that failed before. One that fails again keeps its
 *  mark, for the next time. */
const loadFailedStyles = (name) => Promise.all(linksTo(name, "stylesheet")
  .filter(({ dataset }) => "failed" in dataset)
  .map((failed) => new Promise((resolve, reject) => {
    const link = failed.cloneNode();
    link.onload = () => {
      delete link.dataset.failed;
      resolve();
    };
    link.onerror = () => reject(new Error(`${link.href} could not be loaded`));
    failed.replaceWith(link);
  })));

/** Safari's error does not name the file. A page that was not built has no
 *  link to it, and there Chromium's error does. */
const addressOf = (name, error) =>
  linksTo(name, "modulepreload")[0]?.href ?? /https?:\S+\.js\b/.exec(error.message)?.[0];

/** Load the part whose file is called `name` with `load`, a dynamic import. */
export async function loadChunk(name, load, loadFrom = importFrom) {
  await loadFailedStyles(name);
  try {
    return await load();
  } catch (error) {
    if (markFailedStyles(name, error)) throw error;
    const address = addressOf(name, error);
    if (!address) throw error;
    asked += 1;
    return loadFrom(`${address}?again=${asked}`);
  }
}
