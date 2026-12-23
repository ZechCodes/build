// The Device dialog's history entries, and the link of the page it stands over.
//
// The dialog has links of its own, so while it is open the address bar does not
// name the page under it. Each of its entries keeps that page's link:
//
//   base  — the page's link now
//   from  — the page's link as the dialog opened, which the entry left still has
//   steps — the entries back to that one; missing when a link opened the app
//
// A page that keeps its own link in step (a tab, a chat, a file) reads and
// writes it here, so it never writes over the dialog's.

import { pushFrom, settingsReturn } from "./settingsHistory.js";
import { returnFocus } from "./returnFocus.js";

const SAFE_PAGE = "#/inbox";

const entry = () => history.state?.deviceDialog ?? null;

/** The dialog as last stood on, which the entry it is left for cannot say. */
let visit = null;
let leaving = false;

export const isOnDeviceDialog = () => Boolean(entry());
export const pageHash = () => entry()?.base ?? location.hash;

function rebase(base) {
  const deviceDialog = { ...entry(), base };
  visit = { ...visit, ...deviceDialog };
  history.replaceState({ ...history.state, deviceDialog }, "");
}

export function replacePage(state, hash) {
  if (isOnDeviceDialog()) rebase(hash);
  else history.replaceState(state, "", hash);
}

const oneFurther = ({ steps, ...here }) => ({ ...here, ...(steps && { steps: steps + 1 }) });

/** Open the dialog, or another of its pages, on an entry of its own. */
export function pushDeviceDialog(hash, trigger = document.activeElement) {
  if (hash === location.hash) return;
  const here = entry();
  const page = location.hash || SAFE_PAGE;
  const deviceDialog = here ? oneFurther(here) : { base: page, from: page, steps: 1 };
  pushFrom(trigger, hash, { deviceDialog });
  visit = { opener: trigger, ...(here && visit), ...deviceDialog };
}

/** Record a place the dialog's page has moved to itself. */
export function moveDeviceDialog(hash) {
  if (hash === location.hash) return;
  const deviceDialog = oneFurther(entry());
  history.pushState({ deviceDialog }, "", hash);
  visit = { ...visit, ...deviceDialog };
}

function admitDialogEntry(from) {
  const here = entry();
  if (!here) {
    // A pasted or followed link says nothing of the page it was opened over.
    const page = { base: from || SAFE_PAGE, from, ...(from && { steps: 1 }) };
    const deviceDialog = visit ? oneFurther({ base: visit.base, from: visit.from, steps: visit.steps }) : page;
    history.replaceState({ ...history.state, deviceDialog }, "");
    visit = { opener: document.activeElement, followed: !visit, ...visit, ...deviceDialog };
  } else if (visit?.from === here.from) {
    const { base } = visit;
    visit = { ...visit, ...here };
    if (base !== here.base) rebase(base);
  } else visit = { ...here };
}

function leaveVisit() {
  const left = visit;
  visit = null;
  // The page may have moved on while the dialog covered the entry it left.
  if (left && location.hash === left.from && left.base !== left.from) history.replaceState(history.state, "", left.base);
  return left;
}

/**
 * Take up the entry the browser has moved to. `from` is the link it moved from,
 * if any. Answers with the dialog this move opened, turned or left, or null.
 */
export function arriveAtEntry(isDeviceLink, from) {
  leaving = false;
  if (!isDeviceLink) return leaveVisit();
  admitDialogEntry(from);
  return visit;
}

/** The reader has left the dialog for another page than the one under it. */
export function forgetDeviceDialog() {
  visit = null;
}

/** Leave for the page under the dialog. Answers true when that took no
 *  history move, so no arrival will follow. */
export function leaveDeviceDialog() {
  const { steps, base } = entry();
  if (!steps) {
    history.replaceState(null, "", base);
    visit = null;
    return true;
  }
  if (!leaving) history.go(-steps);
  leaving = true;
  return false;
}

/** Give focus back to what opened the dialog, or else to the page's heading.
 *  A followed link leaves the page's entry naming an earlier opener, if any. */
export function focusPageUnder({ opener, followed } = {}) {
  const id = followed ? null : settingsReturn()?.id;
  const element = opener?.isConnected && opener !== document.body ? opener : null;
  returnFocus(() => (id ? document.getElementById(id) : element));
}
