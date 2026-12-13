// Rotating a webhook's credential. The new value arrives once, in the
// webhooks.rotate reply, and lives only in this dialog: it is set as a field's
// value (never markup), never cached, logged or retried with, and dropped when
// the dialog closes. A reply that never arrives cannot be recovered; the
// dialog says so and offers a fresh rotation with a new operation id.
import { copyText } from "./clipboard.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { esc } from "./text.js";
import { fieldTraits } from "./fieldTraits.js";
import { ROTATE_OVERLAP_MINUTES, utcText } from "./webhookModel.js";

// Refusals that say the bridge changed nothing; anything else may have rotated.
const REFUSALS = new Set(["conflict", "not_found", "invalid_params", "unsupported_feature"]);

const MODES = [
  ["immediate", "Revoke the old credential now"],
  ["overlap", `Keep the old credential for up to ${ROTATE_OVERLAP_MINUTES} minutes`],
];

const choiceHtml = hook => `
  <h3 id="webhook-rotate-title">Rotate credential for ${esc(hook.label || "this webhook")}</h3>
  <p class="sub">Build shows the new credential once and does not save it.</p>
  <fieldset class="webhook-rotate-modes"><legend>The old credential</legend>
    ${MODES.map(([mode, label], index) => `<label><input type="radio" name="webhook-rotate-mode" value="${mode}"${index ? "" : " checked"}> ${esc(label)}</label>`).join("")}
  </fieldset>
  <div class="row"><button class="btn" type="button" data-rotate-close>Cancel</button>
    <button class="btn primary" type="button" data-rotate-send>Rotate</button></div>`;

const sendingHtml = () => '<h3 id="webhook-rotate-title">Rotating…</h3><p class="sub" role="status">Waiting for the device.</p>';

const shownHtml = result => `
  <h3 id="webhook-rotate-title">New credential</h3>
  <p class="sub"><strong>This is the only time Build shows this credential.</strong></p>
  <p class="sub">Build does not save it. If you lose it, rotate again.</p>
  <div class="field"><label for="webhook-rotate-value">${esc(result.header_name || "Credential")}</label>
    <input id="webhook-rotate-value" readonly aria-label="${esc(result.header_name || "Credential")} value" ${fieldTraits("identifier")}></div>
  <p class="sub">${result.previous_valid_until_ms === null
    ? "The old credential no longer works."
    : `The old credential keeps working until ${esc(utcText(result.previous_valid_until_ms))}.`}</p>
  <p role="status" data-rotate-copied></p>
  <div class="row"><button class="btn" type="button" data-rotate-copy>Copy</button>
    <button class="btn primary" type="button" data-rotate-close>Done</button></div>`;

const lostHtml = () => `
  <h3 id="webhook-rotate-title">Credential not shown</h3>
  <p class="sub">Build cannot show the new credential, and it cannot be recovered.</p>
  <p class="sub">The rotation may still have happened. Rotate again for a new credential; the attempt uses a new operation ID.</p>
  <div class="row"><button class="btn" type="button" data-rotate-close>Close</button>
    <button class="btn primary" type="button" data-rotate-send>Rotate again</button></div>`;

const refusedHtml = message => `
  <h3 id="webhook-rotate-title">Credential not rotated</h3>
  <p class="sub" role="alert">${esc(message)}</p>
  <div class="row"><button class="btn primary" type="button" data-rotate-close>Close</button></div>`;

/** Open the rotation dialog for `hook`. `rpc` must be a direct session call. */
export function openRotateDialog({ rpc, hook, host = document.body, onClosed = () => {} }) {
  let credential = null;
  let sending = false;
  let closed = false;
  let mode = "immediate";
  const { body, close } = openModal({
    dialogHtml: modalDialogHtml("", { className: "webhook-rotate", labelledBy: "webhook-rotate-title" }),
    host, trap: true, canDismiss: () => !sending && closing(),
    onClose: () => { forget(); onClosed(); },
  });
  // The modal runs onClose after its hide animation, and the body stays
  // attached until then. Closing starts here (Done, Escape, the scrim or
  // dispose): the credential goes now and a reply landing later is ignored.
  function closing() {
    closed = true;
    forget();
    return true;
  }
  const closeNow = () => closing() && close();
  const show = html => { if (!closed) body.innerHTML = html; };
  function forget() {
    credential = null;
    const field = body.querySelector("#webhook-rotate-value");
    if (field) field.value = "";
    body.replaceChildren();
  }
  function reveal(result) {
    if (closed) return;
    if (result?.credential_state !== "shown" || typeof result.credential !== "string") return show(lostHtml());
    credential = result.credential;
    show(shownHtml(result));
    const field = body.querySelector("#webhook-rotate-value");
    field.value = credential;
    field.focus();
    field.select();
  }
  async function send() {
    mode = body.querySelector("[name=webhook-rotate-mode]:checked")?.value || mode;
    sending = true;
    show(sendingHtml());
    try {
      const result = await rpc("webhooks.rotate", { hook_id: hook.hook_id, mode, operation_id: crypto.randomUUID() });
      reveal(result);
    } catch (error) {
      show(REFUSALS.has(error?.code) ? refusedHtml(error.message) : lostHtml());
    } finally {
      sending = false;
    }
  }
  async function copy() {
    if (credential === null) return;
    const copied = await copyText(credential, { clipboard: navigator.clipboard });
    const status = body.querySelector("[data-rotate-copied]");
    if (status) status.textContent = copied ? "Copied." : "Copy failed. Select the value and copy it yourself.";
  }
  const actions = { "[data-rotate-send]": send, "[data-rotate-copy]": copy, "[data-rotate-close]": closeNow };
  body.addEventListener("click", event => {
    const match = Object.keys(actions).find(selector => event.target.closest(selector));
    if (match && !sending) void actions[match]();
  });
  show(choiceHtml(hook));
  return { close: closeNow };
}
