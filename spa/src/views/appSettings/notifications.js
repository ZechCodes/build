// Notifications: a single toggle backed by the browser's push subscription.
import { uiAddress, watchUiState } from "../../core/localUiState.js";
import { disablePush, enablePush, pushState } from "../../push.js";

const TOGGLE = {
  unsupported: { label: "Not available", note: "this browser does not support web push", disabled: true },
  denied: { label: "Blocked", note: "notifications are blocked in your browser settings", disabled: true },
  enabled: { label: "Turn off notifications", note: "this browser gets a nudge when a task needs you" },
};
const TURNED_OFF = { label: "Turn on notifications", note: "off — you'll only see changes when the app is open" };

export async function mountNotificationSettings({ root, registerDispose, isCurrent }) {
  root.innerHTML = `
    <div class="panel">
      <p class="settings-intro">Get a nudge when a task needs you — a plan or diff to review, or an agent that's blocked. Notifications are content-free: they never include your goals, plans, or diffs.</p>
      <div class="addproj">
        <button class="btn" id="pushtoggle" disabled>checking…</button>
        <span class="dim" id="pushstate" role="status"></span>
      </div>
      <div class="adderr" id="pusherr" role="alert"></div>
    </div>`;
  const toggle = root.querySelector("#pushtoggle");
  const refusal = root.querySelector("#pusherr");
  const record = watchUiState(uiAddress({ view: "settings", kind: "push" }), ({ state }) => {
    if (!isCurrent()) return;
    const { label, note, disabled = false } = TOGGLE[state] ?? TURNED_OFF;
    toggle.disabled = disabled;
    toggle.textContent = label;
    root.querySelector("#pushstate").textContent = note;
  });
  registerDispose(record.dispose);
  await record.ready;
  // The browser remains the authority. A cached last-known reading paints
  // immediately; the fresh permission/subscription reading moves the record.
  const refresh = async () => {
    const state = await pushState();
    if (!isCurrent()) return;
    await record.write({
      state,
      permission: typeof Notification === "undefined" ? "unsupported" : Notification.permission,
      subscribed: state === "enabled",
    });
  };
  if (!isCurrent()) return;
  toggle.onclick = async () => {
    toggle.disabled = true;
    refusal.textContent = "";
    try {
      const state = await pushState();
      if (!isCurrent()) return;
      if (state === "enabled") await disablePush();
      else await enablePush();
    } catch (error) {
      refusal.textContent = error.message;
    }
    await refresh();
  };
  void refresh().catch(() => {});
}
