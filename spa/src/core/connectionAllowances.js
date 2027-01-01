import { setupHostedTunnel } from "../api.js";
import { deviceFor, onDevicesChanged, refreshDevices } from "../devices.js";
import { refreshAccountUsage, watchAccountUsage } from "./accountUsage.js";
import { confirmAction } from "./confirm.js";
import { captureSettingsAccount } from "./settingsAccount.js";
import { turnDetailsText, watchTurnDetails } from "./turnNotice.js";

function setupOffer(deviceId) {
  const device = deviceFor(deviceId);
  if (!device || device.approved === false || device.transport?.source !== "webrtc") return;
  const offer = device.transport.tunnel_setup;
  if (typeof offer?.revision === "string" && offer.revision) return offer;
}

function explainFailure(status) {
  if (status === 409) return "Tunnel availability changed. Check the latest options before trying again.";
  if (status === 403) return "Tunnel setup is no longer available for this device.";
  return "Couldn’t confirm tunnel setup. Check the device’s connection options before trying again.";
}

// Setup reserves a slot. Choosing the new route and accepting its actual
// origin remain separate actions in the existing connection picker.
export function mountConnectionAllowances(host, deviceId) {
  const account = captureSettingsAccount();
  if (!account) return { close() {}, dispose() {} };
  const turn = host.querySelector("[data-turn-notice]");
  const status = host.querySelector("[data-tunnel-status]");
  const button = host.querySelector("[data-tunnel-setup]");
  let review;
  let saving = false;
  let active = true;
  let result = "";
  let submitted;

  const paint = () => {
    const offer = setupOffer(deviceId);
    button.hidden = offer?.state !== "available" || submitted === offer?.revision || !account.current();
    button.disabled = saving;
    if (offer?.state === "limit") status.textContent = "All hosted tunnel slots are in use. See Insights for the devices holding them.";
    else status.textContent = result;
    status.hidden = !status.textContent;
  };
  const submit = async (revision) => {
    if (!active || !account.current()) return;
    const current = setupOffer(deviceId);
    if (current?.state !== "available" || current.revision !== revision) {
      result = explainFailure(409);
      paint();
      return;
    }
    saving = true;
    result = "Reserving a tunnel slot…";
    paint();
    try {
      const { status } = await setupHostedTunnel(deviceId, revision);
      submitted = revision;
      result = status === "ready" ? "Your tunnel is ready." : "Setting up your tunnel…";
    } catch (error) {
      result = explainFailure(error.status);
    }
    saving = false;
    if (!account.current()) return;
    if (active) paint();
    void refreshDevices().catch(() => {});
    void refreshAccountUsage();
  };
  button.onclick = async () => {
    const offer = setupOffer(deviceId);
    if (offer?.state !== "available" || review || saving) return;
    review = new AbortController();
    const confirmed = await confirmAction({
      title: "Set up Build HTTPS tunnel?",
      intro: deviceFor(deviceId)?.transport?.build_webrtc === true
        ? "This reserves one tunnel slot for this device. WebRTC stays available. Choose the tunnel separately to use it."
        : "This reserves one tunnel slot for this device. When the tunnel is ready, WebRTC may be disabled. Choose the tunnel separately to use it.",
      warnings: ["Cloudflare can read or change your code, prompts, temporary access codes and terminal traffic sent through the tunnel."],
      confirmLabel: "Set up tunnel",
      scrollable: true,
    }, { signal: review.signal });
    review = null;
    if (confirmed) await submit(offer.revision);
  };

  paint();
  const stopDevices = onDevicesChanged(() => {
    if (deviceFor(deviceId)?.transport?.source === "hosted") {
      result = "";
      submitted = null;
    }
    paint();
  });
  let reading;
  const paintTurn = () => {
    turn.textContent = account.current() ? turnDetailsText(reading) : "";
    turn.hidden = !turn.textContent;
  };
  const stopDetails = watchTurnDetails(paintTurn);
  const stopUsage = watchAccountUsage(record => {
    reading = record?.usage?.turn;
    paintTurn();
  });
  const close = () => review?.abort();
  return { close, dispose() {
    active = false;
    close();
    stopDevices();
    stopUsage();
    stopDetails();
    button.onclick = null;
  } };
}
