import { loadDirectSetup } from "./appChunks.js";
import {
  cachedTerminalTransport, connectionOptionsFor, httpPreferenceFor, keepConnection, onHttpPreferencesChanged, restoreHttpConnections,
} from "./httpConnections.js";
import { chooseDeviceTransport, connectDevice } from "../connection.js";
import { deviceMethodSupport, onDeviceMethodSupportChanged, readDeviceMethodSupport } from "./deviceMethodSupport.js";
import { mountDirectHttpsEditor } from "./directHttpsEditor.js";
import { deviceFor, onDevicesChanged, readPresence } from "../devices.js";
import { App } from "../appState.js";
import { contextFor, onDeviceStateChanged } from "./deviceContexts.js";
import { refreshAccountUsage } from "./accountUsage.js";
import { mountConnectionAllowances } from "./connectionAllowances.js";
import { confirmAction } from "./confirm.js";
import { automaticOption as automatic, terminalCompatibilityText, transportReasonText } from "./deviceTransportSelection.js";
import { httpNetworkPermission, requestHttpNetworkPermission } from "./httpNetworkPermission.js";
import { retainMarkup } from "./retainedMarkup.js";
import { esc } from "./text.js";
import "../styles/connectionOptions.css";

const connectionProblems = new Map([
  ["http-sign-in", "Sign in with an account that can access this device."],
  ["http-wrong-bridge", "This HTTPS address answered as a different device."],
  ["http-permission", "Allow local network access in your browser to use this address."],
  ["http-permission-denied", "Allow local network access for this site in your browser settings."],
  ["http-rate-limited", "Too many connection requests. Wait a moment and try again."],
  ["http-network", "Couldn’t reach or verify this HTTPS address. Check network access and certificate trust."],
  ["http-auth", "Your account couldn’t authorize this HTTPS connection."],
  ["http-unsupported", "Update the Build bridge to use this HTTPS connection."],
  ["http-desktop-update", "Update the Build desktop app to use this HTTPS connection."],
]);

const actionProblems = new Map([
  ["binding_mismatch", "This connection changed. Review the latest details and choose it again."],
  ["busy", "Couldn’t save this choice. Try again."],
  ["rate_limited", connectionProblems.get("http-rate-limited")],
]);

const terminalHints = new Map([
  ["update_required", terminalCompatibilityText.get("update_required")],
  ["protocol_error", terminalCompatibilityText.get("update_required")],
  ["webrtc", "Terminal traffic uses WebRTC on this device."],
]);

const pickerHtml = `<h3>Connection options</h3>
  <div class="connection-actions direct-controls" hidden></div>
  <p class="sub" data-direct-update hidden>Update the bridge on this device to add or manage Direct HTTPS addresses.</p>
  <div class="connection-recovery" data-connection-recovery hidden>
    <div role="status">
      <p class="connection-recovery-title" data-recovery-title></p>
      <p data-previous-address hidden></p>
      <p data-recovery-message></p>
    </div>
    <div class="connection-actions">
      <button class="btn primary" type="button" data-connection-review hidden></button>
      <button class="btn" type="button" data-connection-retry>Retry</button>
      <button class="btn" type="button" data-connection-alternatives>Choose another</button>
      <button class="btn" type="button" data-connection-automatic>Use Automatic</button>
    </div>
  </div>
  <p class="connection-action-status" role="status" data-connection-status></p>
  <p class="connection-action-status" role="status" data-turn-notice hidden></p>
  <ul id="device-transport" class="connection-options" aria-label="Connection options" tabindex="-1"></ul>
  <p class="connection-terminal-note" data-connection-terminal hidden></p>
  <div class="connection-actions">
    <button class="btn" type="button" data-tunnel-setup hidden>Set up Build HTTPS tunnel</button>
    <button class="btn" type="button" data-http-permission hidden>Allow browser network access</button>
    <button class="btn" type="button" data-http-remove hidden>Remove saved HTTPS address</button>
  </div>
  <p class="connection-terminal-note" role="status" data-tunnel-status hidden></p>`;

function encryptionLabel(option) {
  if (option.endToEnd) return "End-to-end encrypted";
  if (option.source === "direct") return "Not marked as end-to-end encrypted by the bridge owner";
  return option.source === "hosted" ? "Not end-to-end encrypted" : "Not marked as end-to-end encrypted";
}

function encryptionSwitch(checked) {
  return `<button type="button" class="connection-encryption" role="switch"
    aria-checked="${checked}" aria-labelledby="connection-encryption-label" aria-describedby="connection-encryption-note">
    <span>
      <span id="connection-encryption-label">Only use end-to-end encrypted connections</span>
      <span id="connection-encryption-note">Build can only confirm this for WebRTC so far. Direct HTTPS (including Tailscale) and tunnels won’t be used.</span>
    </span>
    <span class="menu-switch-track" aria-hidden="true"></span>
  </button>`;
}

function optionDetailHtml(option) {
  return `${option.origin ? `<span class="connection-option-address" id="connection-origin-${esc(option.id)}">${esc(option.origin)}</span>` : ""}
    ${option.kind ? `<span class="connection-encryption-label">${encryptionLabel(option)}</span>` : ""}
    <span>${esc(option.reader)}</span>
    ${option.reason ? `<span class="connection-option-reason">${esc(option.reason)}</span>` : ""}`;
}

function addressLabel(option) {
  return option.optionId && option.origin ? " connection-origin-" + esc(option.id) : "";
}

function optionHtml(option, { selected, review, working, encryptedOnly }) {
  const id = esc(option.id);
  const unavailable = option.state !== "ready";
  const state = unavailable ? "Unavailable" : review || (selected ? "Selected" : "");
  return `<li data-patch-key="${id}" data-connection-choice="${id}"${selected ? " data-selected" : ""}>
    <button class="connection-option" type="button" data-connection-pick="${id}"
      aria-disabled="${working || unavailable || (selected && !review)}"
      aria-current="${selected}" aria-labelledby="connection-label-${id}${addressLabel(option)}"
      aria-describedby="connection-detail-${id} connection-state-${id}">
      <span class="connection-option-head">
        <span class="connection-option-label" id="connection-label-${id}">${esc(option.label)}</span>
        <span class="connection-option-state" id="connection-state-${id}" ${state ? "" : "hidden"}>${esc(state)}</span>
      </span>
      <span class="connection-option-detail" id="connection-detail-${id}">${optionDetailHtml(option)}</span>
    </button>
    ${option.id === automatic.id ? encryptionSwitch(encryptedOnly) : ""}
  </li>`;
}

function connectionFailed(context) {
  return Boolean(context?.unsupported || (context?.blocked && context.blocked !== "transport-change"));
}

function consentReminder({ selectedOption, options, selection }, context) {
  const previous = selectedOption.origin;
  const stillListed = options.some((option) => option.id === selectedOption.id && option.origin === previous);
  const migrated = selection.kind === "http";
  const canRetry = migrated && connectionFailed(context);
  const introduction = migrated
    ? `This device is set to use ${selectedOption.label}.`
    : `The saved ${selectedOption.label} details changed.`;
  const problem = canRetry ? connectionProblems.get(context.blocked) || "This device couldn’t connect." : "";
  return {
    title: "Review your saved connection",
    previous,
    reviewLabel: migrated ? "Keep this connection" : stillListed ? "Review connection" : "Review new address",
    message: [introduction, selectedOption.reader, problem].filter(Boolean).join(" "),
    canRetry,
  };
}

function recoveryFor(model, context) {
  const { selectedOption, needsConsent } = model;
  if (!selectedOption) return null;
  if (needsConsent) return consentReminder(model, context);
  if (!needsRecovery(selectedOption, context)) return null;
  const message = selectedOption.reason || connectionProblems.get(context?.blocked)
    || "This device couldn’t connect using the selected option.";
  return { title: `Couldn’t connect using ${selectedOption.label}`, message, canRetry: true };
}

function needsRecovery(option, context) {
  return option.state !== "ready" || connectionFailed(context) || (option.kind === "webrtc" && context?.accountSaysAway);
}

function actionFailure(error, model, deviceId) {
  if (error.code === "busy" && model.selection.storageUnavailable) {
    return "Couldn’t save this choice. Browser storage is unavailable.";
  }
  const explained = recoveryFor(model, contextFor(deviceId)) || automaticHint(model);
  return actionProblems.get(error.code) || (explained ? "" : "Couldn’t connect using this option. Try again.");
}

function automaticHint({ selectedId, selection }) {
  return selectedId === automatic.id && selection.kind === "blocked" ? transportReasonText(selection.reason) : "";
}

function permissionOrigin({ selection }, context) {
  if (selection.kind !== "http" || !selection.origin || window.buildBridgeHttp) return null;
  if (!httpNetworkPermission(selection.origin) || context?.blocked === "http-permission-denied") return null;
  const canAsk = selection.wssOnly || ["http-permission", "http-network"].includes(context?.blocked);
  return canAsk ? selection.origin : null;
}

function watchPicker(host, onClose) {
  const category = host.closest("[data-settings-category]");
  const isOpen = () => !category?.hidden;
  const refresh = () => {
    void readPresence().catch(() => {});
    void refreshAccountUsage();
  };
  if (isOpen()) refresh();
  if (!category) return () => {};
  let wasOpen = isOpen();
  const observer = new MutationObserver(() => {
    const open = isOpen();
    if (open === wasOpen) return;
    wasOpen = open;
    if (open) refresh();
    else onClose();
  });
  observer.observe(category, { attributes: true, attributeFilter: ["hidden"] });
  return () => observer.disconnect();
}

export function mountHttpTransportControls(host, deviceId) {
  host.classList.add("connection-picker");
  host.innerHTML = pickerHtml;
  const list = host.querySelector("#device-transport");
  const paintOptions = retainMarkup(list);
  const status = host.querySelector("[data-connection-status]");
  const recovery = host.querySelector("[data-connection-recovery]");
  const reviewButton = host.querySelector("[data-connection-review]");
  const retry = host.querySelector("[data-connection-retry]");
  const alternatives = host.querySelector("[data-connection-alternatives]");
  const useAutomatic = host.querySelector("[data-connection-automatic]");
  const terminal = host.querySelector("[data-connection-terminal]");
  const remove = host.querySelector("[data-http-remove]");
  const permission = host.querySelector("[data-http-permission]");
  let active = true;
  let model;
  let action = null;
  let message = "";
  let saveFailed = false;
  let review = null;

  const editor = mountDirectHttpsEditor(host.querySelector(".direct-controls"), deviceId, {
    scope: () => {
      const current = deviceFor(deviceId);
      if (!current?.pairing_generation || current.approved === false || !deviceMethodSupport(deviceId, "connections.setup")) return null;
      return JSON.stringify([App.accountEpoch, current.pairing_generation, current.transport_public_key_b64]);
    },
    registeredElsewhere: (origin) => App.devices.some(other => other.id !== deviceId
      && connectionOptionsFor(other.id).options.some(option => option.kind === "http"
        && option.state === "ready" && option.source !== "manual" && option.origin === origin)),
    activeOrigin: () => contextFor(deviceId)?.session?.transportOrigin,
    setup: async (...args) => (await loadDirectSetup()).directHttpsSetup(...args),
    refresh: () => readPresence().catch(() => {}),
  });
  const updateHint = host.querySelector("[data-direct-update]");
  const paintSetup = () => {
    editor.paint();
    const device = deviceFor(deviceId);
    updateHint.hidden = !device || device.approved === false || deviceMethodSupport(deviceId, "connections.setup") !== false;
  };
  const paintRecovery = (context) => {
    const problem = recoveryFor(model, context);
    recovery.hidden = !problem;
    if (!problem) return;
    recovery.querySelector("[data-recovery-title]").textContent = problem.title;
    const address = recovery.querySelector("[data-previous-address]");
    address.textContent = problem.previous || "";
    address.hidden = !problem.previous;
    recovery.querySelector("[data-recovery-message]").textContent = problem.message;
    reviewButton.hidden = !problem.reviewLabel;
    reviewButton.textContent = problem.reviewLabel || "";
    reviewButton.disabled = action?.name === model.selectedId;
    retry.hidden = !problem.canRetry;
    retry.disabled = action?.name === "retry";
    useAutomatic.disabled = action?.name === automatic.id;
  };

  const paint = () => {
    if (!active) return;
    model = connectionOptionsFor(deviceId);
    paintSetup();
    const context = contextFor(deviceId);
    paintOptions([automatic, ...model.options].map((option) => optionHtml(option, {
      selected: model.selectedId === option.id && (!model.needsConsent || option.origin === model.selectedOption?.origin),
      review: model.selectedId === option.id && model.needsConsent && option.state === "ready" ? "Review needed" : "",
      working: action?.name === option.id,
      encryptedOnly: model.encryptedOnly === true,
    })).join(""));
    paintRecovery(context);
    // A failed dial may finish before a policy refresh rules the route out.
    // Always explain the current block, even if an earlier attempt failed.
    const hint = automaticHint(model);
    status.textContent = saveFailed ? [message, hint].filter(Boolean).join(" ") : hint || message;
    terminal.textContent = terminalHints.get(cachedTerminalTransport(deviceId)) || "";
    terminal.hidden = !terminal.textContent;
    remove.hidden = !httpPreferenceFor(deviceId);
    remove.disabled = action?.name === "remove";
    permission.hidden = !permissionOrigin(model, context);
    permission.disabled = action?.name === "permission";
  };

  const act = async (name, progress, run) => {
    if (!active || action?.name === name) return;
    const current = { name };
    action = current;
    saveFailed = false;
    message = progress;
    paint();
    let failure;
    try {
      await run();
    } catch (error) {
      failure = error;
    }
    if (action !== current) return;
    action = null;
    saveFailed = failure?.code === "busy";
    message = failure ? actionFailure(failure, model, deviceId) : "";
    paint();
  };
  const choose = (option) => act(option.id, "Connecting…", () => chooseDeviceTransport(deviceId, { option }));
  const confirmOption = async (option, button) => {
    review = new AbortController();
    const confirmed = await confirmAction({
      title: `Use ${option.label}?`,
      intro: `${option.origin}\n\n${option.reader}`,
      confirmLabel: "Use connection",
      scrollable: true,
    }, { signal: review.signal });
    review = null;
    if (!active) return;
    if (!button.closest("[hidden]")) button.focus({ preventScroll: true });
    if (confirmed) await choose(option);
  };
  const pick = (event) => {
    const button = event.target.closest("[data-connection-pick]");
    if (!button || button.getAttribute("aria-disabled") === "true" || review) return;
    const id = button.dataset.connectionPick;
    const option = id === automatic.id ? automatic : model.options.find((row) => row.id === id);
    if (!option) return;
    const changed = model.needsConsent && model.selectedId === option.id;
    return option.kind === "http" && (option.source !== "direct" || changed) ? confirmOption(option, button) : choose(option);
  };
  list.onclick = (event) => {
    if (!event.target.closest(".connection-encryption")) return pick(event);
    if (review) return;
    // Switch from a pin in one save, without an unrestricted dial in between.
    const option = { ...automatic, encryptedOnly: !model.encryptedOnly };
    return act("encryption-" + option.encryptedOnly, "Saving…", () => chooseDeviceTransport(deviceId, { option }));
  };
  reviewButton.onclick = () => {
    if (!model.needsConsent || review) return;
    const option = model.options.find((row) => row.id === model.selectedId && row.state === "ready");
    if (!option) return;
    if (model.selection.kind !== "http") return confirmOption(option, reviewButton);
    return act(option.id, "Saving…", () => keepConnection(deviceId, option));
  };
  retry.onclick = () => act("retry", "Connecting…", () => connectDevice(deviceId, { reason: "connection-picker-retry" }));
  alternatives.onclick = () => (list.querySelector('[aria-disabled="false"]') || list).focus();
  useAutomatic.onclick = () => choose(automatic);
  remove.onclick = () => act("remove", "Removing saved address…",
    () => chooseDeviceTransport(deviceId, { option: automatic, removeAddress: true }));
  permission.onclick = () => {
    const origin = permissionOrigin(model, contextFor(deviceId));
    const key = model.selection.key;
    if (!origin) return;
    return act("permission", "Checking browser access…", async () => {
      await requestHttpNetworkPermission(origin);
      if (active && model.selection.key === key) await connectDevice(deviceId, { reason: "browser-network-permission" });
    });
  };

  const stops = [
    onHttpPreferencesChanged(paint), onDevicesChanged(paint), onDeviceStateChanged(paint),
    onDeviceMethodSupportChanged((id) => { if (id === deviceId) paintSetup(); }),
  ];
  void readDeviceMethodSupport(deviceId);
  void restoreHttpConnections().then(paint).catch(() => {});
  paint();
  const allowances = mountConnectionAllowances(host, deviceId);
  stops.push(editor.dispose, allowances.dispose, watchPicker(host, () => {
    editor.close();
    review?.abort();
    allowances.close();
  }));
  return () => {
    active = false;
    review?.abort();
    stops.forEach((stop) => stop());
  };
}
