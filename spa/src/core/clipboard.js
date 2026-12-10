import { applyFieldTraits } from "./fieldTraits.js";

/** Copy using the Clipboard API when available, with a textarea fallback. */
export async function copyText(text, { clipboard, page = document } = {}) {
  try {
    if (clipboard?.writeText) {
      await clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the textarea */
  }
  return copyThroughTextarea(text, page);
}

function copyThroughTextarea(text, page) {
  const holder = page.createElement("textarea");
  holder.value = text;
  holder.setAttribute("readonly", "");
  applyFieldTraits(holder, "identifier");
  holder.style.position = "fixed";
  holder.style.opacity = "0";
  page.body.appendChild(holder);
  try {
    holder.select();
    return page.execCommand ? page.execCommand("copy") : false;
  } catch {
    return false;
  } finally {
    holder.remove();
  }
}
