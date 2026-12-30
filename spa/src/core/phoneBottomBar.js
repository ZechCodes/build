import { keyboardInset } from "../terminal/touchKeys.js";
import { mountPhoneConsoleMenu } from "./phoneConsoleMenu.js";
import "../styles/phone-bottom-bar.css";

/** Fixed app menus use the same lower edge as the in-flow reading panes. */
export function abovePhoneBar(document, bottom) {
  const bar = document.getElementById("phone-bottom-bar");
  return bar?.getClientRects().length ? Math.min(bottom, bar.getBoundingClientRect().top) : bottom;
}

/** The page's console and global status keep their nodes. They change parent
 * only at the phone breakpoint, outside either of the panes that can be inert. */
export function mountPhoneBottomBar(bar, consoleRegion, statusTools) {
  if (!bar || !consoleRegion || !statusTools) return null;
  const page = statusTools.parentElement;
  const viewport = window.visualViewport;
  const body = bar.ownerDocument.body;
  let phone = false;
  let stopConsoleMenu;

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
    const parent = phone ? bar : page;
    if (typeof parent.moveBefore === "function") {
      parent.moveBefore(consoleRegion, null);
      parent.moveBefore(statusTools, null);
    } else parent.append(consoleRegion, statusTools);
    bar.hidden = !phone;
    if (phone) stopConsoleMenu = mountPhoneConsoleMenu(bar, consoleRegion);
    else { stopConsoleMenu?.(); stopConsoleMenu = undefined; }
  }

  return { show, dispose: () => show(false) };
}
