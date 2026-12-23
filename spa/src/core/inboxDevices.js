// Which device a row in the rail belongs to, and what that means for the row.
//
// The inbox is one list across every machine on the account, so a row names the
// device that answered for it, and a verb on a row must reach THAT device:
// clearing a row the laptop answered for through the desktop's session would
// clear nothing. So every verb asks this module for its call, which at each
// press either reaches that device or refuses, in a sentence naming what the
// press was for and why the machine cannot take it — the verb sites are written
// once, for every row, whichever machine it came from. A surface that is about one
// machine rather than one row — the create dialog — asks the same way, by
// device id.
//
// Rows mark the presence held in the device cache and keep their controls.
// The call behind each control checks whether the machine can answer.

import { App } from "../app.js";
import { canAnswer, contextFor, creationDevice, homeContext } from "./deviceContexts.js";
import { deviceNameOf } from "./devicePolicy.js";
import { allDevicesOfflineText, deviceOfflineWord } from "./text.js";
import { deviceAwayBecause, deviceAwayMark } from "./deviceAway.js";
import { deviceOfflineNotice } from "./deviceNotice.js";
import { notifyError } from "./notify.js";
import { EMPTY_CATALOG } from "./modelCatalog.js";

/** The machine a surface is about: the one it names, or the one creation goes
 *  to when it names none. */
const contextOf = (deviceId) => (deviceId ? contextFor(deviceId) : homeContext());

/**
 * The harnesses one machine offers, for a surface that starts work there.
 *
 * Asked the same way a call is, so no reader compares device ids or falls back
 * to an account-wide answer: the composer asks for home's, the create dialog
 * and the agent rail for the machine of the address they were given. A machine
 * that cannot answer right now offers what it last said it offered, off disk
 * (Render from cache), and is asked once it can be; one nothing here has held
 * offers the empty catalog — the harness's own default, and nothing to choose
 * between — rather than another machine's list.
 *
 * Asking a machine AGAIN is not this door's business. The settings page that
 * has just changed what a catalog reports holds that machine's context and
 * tells it directly, so a refused re-read still drops what is now known to be
 * stale; a model picker says it opened (`modelPickerOpened`).
 */
export const deviceCatalog = (deviceId) => {
  const context = contextOf(deviceId);
  return context ? context.modelCatalog() : Promise.resolve(EMPTY_CATALOG);
};

/** A model picker opened over this machine's catalog, which is checked behind
 *  it (core/modelCatalog.js). What that finds is heard by following. */
export const modelPickerOpened = (deviceId) => void contextOf(deviceId)?.modelPickerOpened();

/** Hear this machine's catalog change: its answer landing after a surface
 *  painted what the disk held, or the settings page asking it again. */
export const followDeviceCatalog = (deviceId, listener) =>
  contextOf(deviceId)?.onModelCatalogChanged(listener) || (() => {});

/** What a press on a machine that cannot answer says, wherever it was
 *  pressed: one plain sentence naming what the press was for, and why the
 *  machine cannot take it. `doing` is that, in the reader's words — "archive
 *  this workspace"; `context` is the machine's, whose reason is said when it
 *  has one, and a machine that is simply not here is away. */
export const awayRefusal = (doing, context = null) =>
  `Build cannot ${doing} because ${deviceAwayBecause(context)}.`;

/** The words a call is refused with: the sentence for what it was doing when
 *  its caller said, else the machine's short mark. `doing` is a phrase, or —
 *  for a surface that sends more than one verb through the one call, like a
 *  project's settings sheet — a phrase per method. */
function refusalOf(context, doing, method, params) {
  if (!doing) return deviceAwayMark(context);
  return awayRefusal(typeof doing === "function" ? doing(method, params) : doing, context);
}

/**
 * The call a surface about one machine makes: that machine's, or a refusal at
 * the press — so no call site asks whether the machine is there, and no
 * control has to be shut in case it is not.
 *
 * Which it is, is decided at each press, not when the call is handed out: a
 * sheet opened while the machine was away sends once it is back, and one opened
 * while it was here refuses in the sentence once it has gone. A call the
 * machine drops mid-flight, because it went, is refused in that sentence too.
 */
export function deviceCall(deviceId, doing = null) {
  // The same synchronous admission can run before an asynchronous source
  // ownership check, preserving this caller's action-specific refusal.
  const preflight = (...asked) => {
    const context = contextOf(deviceId);
    if (!canAnswer(context)) throw new Error(refusalOf(context, doing, ...asked));
    return context;
  };
  const call = async (...asked) => {
    const context = preflight(...asked);
    try {
      return await context.rpc(...asked);
    } catch (error) {
      const current = contextOf(deviceId);
      throw canAnswer(current) ? error : new Error(refusalOf(current, doing, ...asked));
    }
  };
  return Object.assign(call, { preflight });
}

/** The call a row's verbs make: the row says which machine answered for it, so
 *  no verb site asks whose row it is. */
export const verbCall = (row, doing = null) => deviceCall(row && row.deviceId, doing);

/** Paint the cached offline mark on a row's own device. Client-held rows name
 * no device. The same pass updates the mark on each kept row after a redraw. */
export function paintOfflineRows(list, entryFor, offlineDeviceIds) {
  for (const element of list.querySelectorAll(".inbox-entry")) {
    const offline = offlineDeviceIds.has(entryFor(element.dataset.key)?.deviceId);
    element.classList.toggle("inbox-offline", offline);
    markAway(element, offline);
  }
}

/** Put the mark beside the row's other tags, ahead of the unread count. */
function markAway(element, offline) {
  const shown = element.querySelector(".inbox-away");
  if (!offline) {
    shown?.remove();
    return;
  }
  const line = element.querySelector(".inbox-body .inbox-line");
  if (!line) return;
  const word = shown || line.insertBefore(document.createElement("span"), line.querySelector(".badge"));
  word.className = "dim inbox-away";
  word.textContent = deviceOfflineWord;
}

/**
 * Where creation goes, in the shape a creation sheet is opened with: that
 * machine's caller and the account's name for it.
 *
 * Null while that machine cannot answer — and the reader is told so under
 * `refusal`, because a control that quietly does nothing is a fault to whoever
 * pressed it. The sheet itself never learns any of this: it is handed one
 * caller and asks nothing about devices. The machine's id rides along for
 * whoever has to stamp it onto what the sheet made, since a fresh creation
 * answer names no machine of its own.
 */
export function creationTarget(refusal) {
  const context = homeContext();
  if (canAnswer(context)) {
    return { callRpc: context.rpc, deviceId: context.deviceId, deviceName: deviceNameOf(App.devices, context.deviceId) };
  }
  notifyError(refusal, creationRefusal());
  return null;
}

/** The reconnect-aware caller for an explicitly chosen creation device. */
export function creationCall(deviceId) {
  const context = contextFor(deviceId);
  if (context?.rpc) return context.rpc;
  return () => Promise.reject(new Error(deviceOfflineNotice(deviceId)));
}

/**
 * Why creation cannot go anywhere right now.
 *
 * The machine it goes to, named: the account knows which one that is long
 * before it can answer — a picked device that is up by the list and still
 * handshaking has no context yet, while every other machine is live, and saying
 * every device is offline there is simply untrue. That sentence is for the case
 * it describes: no machine to name at all.
 */
function creationRefusal() {
  const deviceId = creationDevice();
  return deviceId ? deviceOfflineNotice(deviceId) : allDevicesOfflineText();
}
