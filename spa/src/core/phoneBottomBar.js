import { keyboardInset } from "../terminal/touchKeys.js";
import "../styles/phone-bottom-bar.css";

/** The page's console and global status keep their nodes. They change parent
 * only at the phone breakpoint, outside either of the panes that can be inert. */
export function mountPhoneBottomBar(bar, consoleRegion, statusTools) {
  if (!bar || !consoleRegion || !statusTools) return null;
  const page = statusTools.parentElement;
  const viewport = window.visualViewport;
  const body = bar.ownerDocument.body;
  let phone = false;

  const fit = () => {
    const inset = viewport?.scale > 1 ? 0 : keyboardInset(window);
    body.style.setProperty("--phone-keyboard-inset", `${inset}px`);
  };

  function show(next) {
    if (phone === next) return;
    phone = next;
    const method = phone ? "addEventListener" : "removeEventListener";
    viewport?.[method]("resize", fit);
    viewport?.[method]("scroll", fit);
    window[method]("resize", fit);
    if (phone) fit();
    else body.style.removeProperty("--phone-keyboard-inset");
    (phone ? bar : page).append(consoleRegion, statusTools);
    bar.hidden = !phone;
  }

  return { show, dispose: () => show(false) };
}
