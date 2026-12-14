// Rotating a webhook's credential. The new value arrives once, in the
// webhooks.rotate reply, and lives only in this dialog: it is set as a field's
// value (never markup), never cached, logged or retried with, and dropped when
// the dialog closes. A reply that never arrives cannot be recovered; the
// dialog says so and offers a fresh rotation with a new operation id.
// A hook whose first credential was never shown gets the same flow as an
// immediate rotation, worded as getting a credential (`firstCredential`).
import { copyText } from "./clipboard.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { esc } from "./text.js";
import { fieldTraits } from "./fieldTraits.js";
import { ROTATE_OVERLAP_MINUTES, rotationOutcomeOf, utcText } from "./webhookModel.js";

// Refusals that say the bridge changed nothing; anything else may have rotated.
const REFUSALS = new Set(["conflict", "not_found", "invalid_params", "unsupported_feature"]);

const MODES = [
  ["immediate", "Revoke the old credential now"],
  ["overlap", `Keep the old credential for up to ${ROTATE_OVERLAP_MINUTES} minutes`],
];

const MODE_CHOICE = `<fieldset class="webhook-rotate-modes"><legend>The old credential</legend>
    ${MODES.map(([mode, label], index) => `<label><input type="radio" name="webhook-rotate-mode" value="${mode}"${index ? "" : " checked"}> ${esc(label)}</label>`).join("")}
  </fieldset>`;

const REPLACES = "If you lose it, getting a new one replaces it.";

// The words that differ between rotating a credential and getting the first.
const COPY = {
  rotate: {
    title: label => `Rotate credential for ${label}`,
    intro: "Build shows the new credential once and does not save it.",
    choice: MODE_CHOICE, send: "Rotate", sending: "Rotating…", refused: "Credential not rotated",
    shownTitle: "New credential",
    keep: "Build does not save it. If you lose it, rotate again.",
    lost: "Build cannot show the new credential, and it cannot be recovered.",
    lostNext: "The rotation may still have happened. Rotate again for a new credential; the attempt uses a new operation ID.",
    again: "Rotate again",
    supersededNext: "Rotate again to see a new one.",
    previous: result => result.previous_valid_until_ms === null
      ? "The old credential no longer works."
      : `The old credential keeps working until ${esc(utcText(result.previous_valid_until_ms))}.`,
  },
  first: {
    title: label => `Get credential for ${label}`,
    intro: `Build shows this credential once and does not save it. ${REPLACES}`,
    choice: "", send: "Get credential", sending: "Getting credential…", refused: "Credential not issued",
    shownTitle: "Your credential",
    keep: `Build does not save it. ${REPLACES}`,
    lost: "Build cannot show the credential, and it cannot be recovered.",
    lostNext: "A credential may still have been made. Get a new one; it replaces any made before.",
    again: "Get a new credential",
    supersededNext: "Get a new one to see it; it replaces any made before.",
    previous: () => "",
  },
};

const choiceHtml = (hook, words) => `
  <h3 id="webhook-rotate-title">${esc(words.title(hook.label || "this webhook"))}</h3>
  <p class="sub">${esc(words.intro)}</p>
  ${words.choice}
  <div class="row"><button class="btn" type="button" data-rotate-close>Cancel</button>
    <button class="btn primary" type="button" data-rotate-send>${esc(words.send)}</button></div>`;

const sendingHtml = words => `<h3 id="webhook-rotate-title">${esc(words.sending)}</h3><p class="sub" role="status">Waiting for the device.</p>`;

const shownHtml = (result, words) => `
  <h3 id="webhook-rotate-title">${esc(words.shownTitle)}</h3>
  <p class="sub"><strong>This is the only time Build shows this credential.</strong></p>
  <p class="sub">${esc(words.keep)}</p>
  <div class="field"><label for="webhook-rotate-value">${esc(result.header_name || "Credential")}</label>
    <input id="webhook-rotate-value" readonly aria-label="${esc(result.header_name || "Credential")} value" ${fieldTraits("identifier")}></div>
  ${words.previous(result) ? `<p class="sub">${words.previous(result)}</p>` : ""}
  <p role="status" data-rotate-copied></p>
  <div class="row"><button class="btn" type="button" data-rotate-copy>Copy</button>
    <button class="btn primary" type="button" data-rotate-close>Done</button></div>`;

const lostHtml = words => `
  <h3 id="webhook-rotate-title">Credential not shown</h3>
  <p class="sub">${esc(words.lost)}</p>
  <p class="sub">${esc(words.lostNext)}</p>
  <div class="row"><button class="btn" type="button" data-rotate-close>Close</button>
    <button class="btn primary" type="button" data-rotate-send>${esc(words.again)}</button></div>`;

const supersededHtml = words => `
  <h3 id="webhook-rotate-title">Credential not shown</h3>
  <p class="sub">A newer rotation replaced this one.</p>
  <p class="sub">This credential cannot be recovered. ${esc(words.supersededNext)}</p>
  <div class="row"><button class="btn" type="button" data-rotate-close>Close</button>
    <button class="btn primary" type="button" data-rotate-send>${esc(words.again)}</button></div>`;

const refusedHtml = (message, words) => `
  <h3 id="webhook-rotate-title">${esc(words.refused)}</h3>
  <p class="sub" role="alert">${esc(message)}</p>
  <div class="row"><button class="btn primary" type="button" data-rotate-close>Close</button></div>`;

/** Open the rotation dialog for `hook`. `rpc` must be a direct session call. */
export function openRotateDialog({
  rpc, hook, host = document.body, onClosed = () => {}, onSuperseded = () => {}, firstCredential = false,
}) {
  const words = firstCredential ? COPY.first : COPY.rotate;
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
  const outcomes = {
    lost: () => show(lostHtml(words)),
    superseded: ({ credential: newer }) => {
      onSuperseded(newer);
      show(supersededHtml(words));
    },
    shown: ({ secret }, result) => {
      if (closed) return;
      credential = secret;
      showValue(result);
    },
  };
  function reveal(result) {
    const outcome = rotationOutcomeOf(result);
    outcomes[outcome.kind](outcome, result);
  }
  function showValue(result) {
    show(shownHtml(result, words));
    const field = body.querySelector("#webhook-rotate-value");
    field.value = credential;
    field.focus();
    field.select();
  }
  async function send() {
    mode = body.querySelector("[name=webhook-rotate-mode]:checked")?.value || mode;
    sending = true;
    show(sendingHtml(words));
    try {
      const result = await rpc("webhooks.rotate", { hook_id: hook.hook_id, mode, operation_id: crypto.randomUUID() });
      reveal(result);
    } catch (error) {
      show(REFUSALS.has(error?.code) ? refusedHtml(error.message, words) : lostHtml(words));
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
  show(choiceHtml(hook, words));
  return { close: closeNow };
}
