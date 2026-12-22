// One search, standing in either of two places: a panel over the Inbox, opened
// from its Search button, or a dialog in the middle of the window, opened from
// the keyboard wherever the reader is.
//
// Both hold the same element. Asking for the dialog while the panel is open
// moves it there with its query, tab and caret.

import { createGlobalSearchView } from "./globalSearchView.js";
import { searchResults } from "./globalSearchModel.js";
import { createInboxPanel } from "./inboxPanel.js";
import { modalDialogHtml, openModal } from "./modal.js";

/**
 * `sources()` gathers what there is to search (core/globalSearchSources.js).
 * `choose(row)` opens a result, and may answer with the element to focus when
 * opening it moved the focus nowhere.
 */
export function createGlobalSearch({ sources, choose, page = document }) {
  let gathered = null;
  let panel = null;
  let modal = null;
  const view = createGlobalSearchView({
    page,
    read: (asked) => searchResults(gathered ??= sources(), asked),
    choose: chooseRow,
  });
  const isOpen = () => Boolean(modal || panel?.isOpen());

  function begin() {
    gathered = null;
    view.reset();
  }

  function chooseRow(row) {
    if (!isOpen()) return;
    const dialog = modal;
    if (dialog) leaveDialog(null);
    else panel?.close({ returnFocus: false });
    const landing = choose(row) || null;
    if (dialog) dialog.origin = landing;
  }

  /** `origin` is given the focus once the dialog has gone, if nothing else
   *  has taken it by then. */
  function leaveDialog(origin = modal?.origin) {
    if (!modal) return;
    const dialog = modal;
    modal = null;
    dialog.origin = origin;
    void dialog.close();
  }

  /** Escape and a press outside leave by the way every other close does, so the
   *  search counts as closed from the first frame. */
  function dismiss() {
    if (!view.composing()) leaveDialog();
    return false;
  }

  const unfocused = () => page.activeElement === page.body || !page.activeElement;

  function openDialog(origin) {
    const dialog = { origin };
    const opened = openModal({
      dialogHtml: modalDialogHtml('<h2 class="sr-only" id="global-search-title">Search</h2>', { className: "global-search-dialog", labelledBy: "global-search-title" }),
      scrimId: "global-search-scrim", initialFocus: ".global-search-input", trap: true,
      canDismiss: dismiss,
      restoreFocus: () => (unfocused() ? dialog.origin : null),
    });
    dialog.close = opened.close;
    modal = dialog;
    opened.body.append(view.element);
    opened.admitFocus();
  }

  /** Move an open panel's search to the dialog, caret and all. */
  function promote() {
    const { selectionStart, selectionEnd } = view.input;
    const held = panel.element.contains(page.activeElement) || page.activeElement === panel.button;
    openDialog(held ? panel.button : page.activeElement);
    panel.close({ returnFocus: false });
    view.input.focus({ preventScroll: true });
    view.input.setSelectionRange(selectionStart, selectionEnd);
  }

  function openCentered() {
    if (modal) {
      view.input.focus({ preventScroll: true });
      view.input.select();
      return;
    }
    if (panel?.isOpen()) return promote();
    openDialog(page.activeElement);
    begin();
    view.input.focus({ preventScroll: true });
  }

  /** The search panel of one Inbox header, hung from its Search button. */
  function mountInline(button) {
    const mounted = createInboxPanel({
      button, label: "Search", className: "inbox-search-panel",
      focusTarget: () => view.input, focusOnHover: true,
      onOpen: () => {
        leaveDialog(null);
        mounted.element.append(view.element);
        begin();
      },
    });
    panel = { ...mounted, button };
    return mounted;
  }

  function refresh() {
    gathered = null;
    if (isOpen()) view.refresh();
  }

  function close() {
    leaveDialog();
    panel?.close({ returnFocus: false });
  }

  return { mountInline, openCentered, close, refresh, isOpen };
}
