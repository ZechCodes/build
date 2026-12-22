// Taking a machine off the account, behind a confirmation.
import { revokeDevice } from "../../api.js";
import { retireDevice } from "../../connection.js";
import { cacheRevokedDevice } from "../../devices.js";
import { confirmAction } from "../../core/confirm.js";

export const deactivateDeviceHtml = () => `<div class="panel danger-zone">
      <h3>Deactivate device</h3>
      <p class="dim">Remove this device's access to your account. It will need to be paired again before it can reconnect.</p>
      <button class="btn danger" id="device-deactivate" type="button">Deactivate device…</button>
      <p id="device-deactivate-status" role="status" aria-live="polite"></p>
    </div>`;

const confirmDeactivation = (name) => confirmAction({
  title: `Deactivate ${name}?`,
  warnings: ["This device must be paired again before it can reconnect."],
  actions: ["Revoke this device's access to your account.", "Close its active connection and remove its local session data."],
  confirmLabel: "Deactivate device",
  danger: true,
});

/** `release` stops everything the page holds on the machine, before its local
 *  data goes. */
export function mountDeactivateDevice(root, { id, deviceName, isActive, release }) {
  const button = root.querySelector("#device-deactivate");
  const status = root.querySelector("#device-deactivate-status");
  const ready = () => {
    button.textContent = "Deactivate device…";
    button.disabled = false;
  };
  const revoke = async () => {
    button.textContent = "Deactivating…";
    try {
      await revokeDevice(id);
      await cacheRevokedDevice(id);
      release();
      retireDevice(id);
    } catch (error) {
      if (!isActive()) return;
      status.textContent = error.message;
      ready();
    }
  };
  button.onclick = async () => {
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "";
    const confirmed = await confirmDeactivation(deviceName());
    if (!isActive()) return;
    if (confirmed) return revoke();
    ready();
    button.focus();
  };
}
