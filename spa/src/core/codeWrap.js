// Whether code blocks wrap their long lines or let them scroll sideways: one
// choice for every block, kept on this device. The root element carries it for
// the stylesheet, and the renderer reads it for what each toggle says of itself,
// so a repaint draws the choice the reader made.

const WRAP_KEY = "build.codeWrap";
const WRAP_ATTRIBUTE = "data-code-wrap";

let wraps = false;

/** Whether long code lines wrap right now. Scrolling is the default. */
export const codeWraps = () => wraps;

function apply(choice, doc) {
  wraps = choice;
  doc.documentElement.toggleAttribute(WRAP_ATTRIBUTE, choice);
}

/** Take up the choice this device holds. */
export function restoreCodeWrap(doc = document, storage = localStorage) {
  let held = null;
  try {
    held = storage.getItem(WRAP_KEY);
  } catch { /* private mode: the default stands */ }
  apply(held === "on", doc);
}

/** Make a choice, and keep it where the browser lets one be kept. */
export function chooseCodeWrap(choice, doc = document, storage = localStorage) {
  apply(choice, doc);
  try {
    storage.setItem(WRAP_KEY, choice ? "on" : "off");
  } catch { /* private mode: the choice lasts for this visit */ }
}
