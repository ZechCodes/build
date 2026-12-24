// A device's dashboard over the page the reader was on, which stays as it was.
//
// The address bar decides what the dialog shows (core/deviceDialogHistory.js).
// A page of the dashboard that moves its own place (a range, a day) is left
// standing; any other change of link draws the page it names.

import { modalDialogHtml, openModal } from "../../core/modal.js";
import { moveDeviceDialog } from "../../core/deviceDialogHistory.js";
import { notifyNavigationCommitted } from "../../core/navigationLifetime.js";
import { restoreProjectSettingsTrigger } from "../../core/projectSettingsHistory.js";
import { hashFromRoute, routeFromHash } from "../../core/router.js";
import { restoreSettingsTrigger } from "../../core/settingsHistory.js";
import { ICON_X } from "../../core/icons.js";
import { renderDeviceDashboard } from "./page.js";
import "../../styles/deviceDashboard.css";

const TITLE = "[data-dashboard-title]";

const dialogHtml = () => modalDialogHtml(
  `<button type="button" class="device-dialog-close" data-device-dialog-close aria-label="Close" title="Close">${ICON_X}</button>
  <div class="device-dialog-page"></div>`,
  { className: "device-dialog", labelledBy: "device-dialog-title" },
);

let open = null;
let leaving = null;

function openDialog(leave) {
  leaving?.setVisible(false); // one still fading out would stand beside this one
  const modal = openModal({
    dialogHtml: dialogHtml(), scrimId: "device-dialog-scrim", initialFocus: TITLE, trap: true,
    // Every way out goes through history, which then hides the dialog.
    canDismiss: () => { leave(); return false; },
    // The Add project sheet stands over it and has the keyboard while it does.
    isCovered: () => Boolean(document.querySelector("#scrim.show")),
  });
  modal.body.querySelector("[data-device-dialog-close]").onclick = leave;
  modal.admitFocus();
  return { modal, page: null, hash: null };
}

function drawPage(dialog) {
  if (dialog.page) {
    notifyNavigationCommitted(); // sheets opened from the page go with it
    dialog.page.dispose();
  }
  dialog.page = renderDeviceDashboard(dialog.modal.body.querySelector(".device-dialog-page"), routeFromHash(location.hash), {
    move: (route) => {
      moveDeviceDialog(hashFromRoute(route));
      dialog.hash = location.hash;
    },
  });
  dialog.hash = location.hash;
}

function focusPage({ body }) {
  if (restoreSettingsTrigger(body) || restoreProjectSettingsTrigger(body)) return;
  body.querySelector(TITLE).focus({ preventScroll: true });
}

/** Show what the address bar names. `leave` goes back to the page under it. */
export function showDeviceDialog(leave) {
  if (open?.hash === location.hash) return;
  open ??= openDialog(leave);
  drawPage(open);
  const shown = open;
  // After whatever is drawing the page under it has placed its own focus.
  queueMicrotask(() => { if (open === shown) focusPage(shown.modal); });
}

export function hideDeviceDialog() {
  if (!open) return;
  const { modal, page } = open;
  open = null;
  page.dispose();
  leaving = modal;
  void modal.close();
}
