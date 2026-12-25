// Metadata-only presentation for staged and sent secrets, plus the one modal
// that ever holds a live value. Values stay in the password field and the
// immediate stage request; neither chip markup nor controller state retains
// one after submission or dismissal.

import { fieldTraits } from "./fieldTraits.js";
import { ICON_EYE, ICON_EYE_OFF, ICON_SECRET, ICON_PLUS, ICON_X } from "./icons.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { secretExpiryButtonHtml, secretExpiryOptionsHtml, wireSecretExpiry } from "./secretExpiry.js";
import { secretChipLabel } from "./secretLabels.js";
import { esc } from "./text.js";

export { secretChipLabel } from "./secretLabels.js";

export { secretTtlSeconds } from "./secretExpiry.js";

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
export const validSecretName = (name) => NAME_PATTERN.test(String(name || ""));

export const secretComposerAvailable = (cachedSupport, threadId) => cachedSupport === true && Boolean(threadId);

const secretChipHtml = (metadata, removable) => {
  const label = secretChipLabel(metadata);
  const id = metadata?.secret_id || "";
  const remove = removable && id
    ? `<button type="button" class="composer-chip-remove" data-secret-remove="${esc(id)}" aria-label="Remove ${esc(metadata.name || "secret")}">${ICON_X}</button>`
    : "";
  return `<div class="composer-chip secret-chip" data-secret-id="${esc(id)}">
    <span class="secret-chip-icon" aria-hidden="true">${ICON_SECRET}</span>
    <span class="secret-chip-label">${esc(label)}</span>${remove}
  </div>`;
};

export const secretChipsHtml = (entries = [], { removable = true } = {}) =>
  entries.map((entry) => secretChipHtml(entry, removable)).join("");

function scopePickerHtml(scope, environmentAvailable) {
  return `    <fieldset class="secret-scope">
      <legend>Scope</legend>
      <label><input type="radio" name="secret-scope" value="agent"${scope === "agent" ? " checked" : ""} />
        <span><strong>Agent</strong><small>Limited to this agent’s conversation.</small></span>
      </label>
      <label><input type="radio" name="secret-scope" value="project"${scope === "project" ? " checked" : ""} />
        <span><strong>Project</strong><small>Available to current agents in this project.</small></span>
      </label>
      ${environmentAvailable ? `<label><input type="radio" name="secret-scope" value="environment"${scope === "environment" ? " checked" : ""} />
        <span><strong>This environment</strong><small>Available to current agents in every project in this environment.</small></span>
      </label>` : ""}
    </fieldset>
`;
}

const threadModalCopy = {
  intro: "The value is sealed to this device and is not included in the message.",
  expiry: "The expiry starts when the message is sent.",
  scopeHtml: scopePickerHtml,
};

const taskModalCopy = {
  intro: "The value is sealed to this device and kept out of the task text.",
  expiry: "The expiry starts when the secret is attached to the task.",
  scopeHtml: () => '<p class="sub"><strong>Project</strong> · Available to current agents in this project.</p>',
};

function secretRowHtml(index) {
  const suffix = index ? `-${index}` : "";
  return `<fieldset class="secret-row" data-secret-row aria-label="Secret">
    <label class="secret-field-label">Name
      <input id="secret-key${suffix}" name="secret-key" type="text" maxlength="64" placeholder="TEST_TOKEN" ${fieldTraits("identifier")} />
    </label>
    <div>
      <label class="secret-field-label" for="secret-value${suffix}">Value</label>
      <div class="secret-value-field">
        <input id="secret-value${suffix}" name="secret-value" type="password" ${fieldTraits("identifier")} />
        <button type="button" class="iconbtn secret-reveal" data-secret-reveal aria-label="Show secret" aria-pressed="false">${ICON_EYE}</button>
      </div>
    </div>
    <div class="secret-row-controls">
      ${secretExpiryButtonHtml(suffix)}
      <button type="button" class="iconbtn secret-row-remove" data-secret-row-remove aria-label="Remove secret row">${ICON_X}</button>
    </div>
    ${secretExpiryOptionsHtml(suffix)}
    <span class="secret-expiry-summary" data-expiry-summary>No expiry</span>
  </fieldset>`;
}

export function secretModalHtml({ scope = "agent", environmentAvailable = false, mode } = {}) {
  const copy = mode === "task" ? taskModalCopy : threadModalCopy;
  return modalDialogHtml(`<h3 id="secret-modal-title">Attach secrets</h3>
    <p class="sub secret-modal-intro">${copy.intro}</p>
    <div data-secret-rows>${secretRowHtml(0)}</div>
    <button type="button" class="btn mini secret-add" data-secret-add>${ICON_PLUS} Add another secret</button>
    ${copy.scopeHtml(scope, environmentAvailable)}
    <p class="sub secret-ttl-note">${copy.expiry}</p>
    <div class="warn secret-modal-error" data-secret-error aria-live="polite" hidden></div>
    <div class="row secret-modal-actions">
      <button type="button" class="btn" data-secret-cancel>Cancel</button>
      <button type="button" class="btn primary" data-secret-submit>Attach secret</button>
    </div>`, { className: "modal-secret", labelledBy: "secret-modal-title" });
}

const nameError = "Use 1–64 letters, numbers, _, . or -. Start with a letter or _.";
const MAX_SECRETS = 10;
const capacityError = `You can attach up to ${MAX_SECRETS} secrets.`;
const defaultEntries = () => [];

function pickedScope(body, mode) {
  if (mode === "task") return "project";
  return body.querySelector('[name="secret-scope"]:checked')?.value || "agent";
}

function wireSecretRow(element) {
  const name = element.querySelector('[name="secret-key"]');
  const value = element.querySelector('[name="secret-value"]');
  const reveal = element.querySelector("[data-secret-reveal]");
  const remove = element.querySelector("[data-secret-row-remove]");
  const expiry = wireSecretExpiry(element);
  let recoveryId;

  function show(revealed) {
    value.type = revealed ? "text" : "password";
    reveal.setAttribute("aria-pressed", String(revealed));
    reveal.setAttribute("aria-label", revealed ? "Hide secret" : "Show secret");
    reveal.innerHTML = revealed ? ICON_EYE_OFF : ICON_EYE;
  }

  reveal.onpointerdown = event => event.preventDefault();
  reveal.onclick = () => {
    const revealed = value.type === "password";
    value.focus();
    show(revealed);
  };
  value.onblur = () => show(false);

  function wipe() {
    value.value = "";
    show(false);
  }

  return {
    element, name, value, remove, expiry, wipe,
    get uncertain() { return Boolean(recoveryId); },
    get requestId() { return recoveryId; },
    recoverWith(requestId) { recoveryId = requestId; },
    lock(busy, removable) {
      remove.hidden = !removable;
      for (const field of element.querySelectorAll("input, select, button")) field.disabled = busy;
      name.readOnly = Boolean(recoveryId);
      if (!recoveryId) return;
      for (const field of element.querySelectorAll("[data-expiry-clock], [data-expiry-custom] input, [data-expiry-custom] select, [data-expiry-back], [data-expiry-choice]")) {
        field.disabled = true;
      }
    },
    input(scope) {
      const key = name.value.trim();
      if (!validSecretName(key)) throw new Error(nameError);
      if (!value.value) throw new Error("Enter a secret value.");
      const ttlSeconds = expiry.read();
      return { name: key, scope, ttlSeconds, value: "", clearValue: wipe };
    },
  };
}

function prepareBatch(rows, scope, staged, limit) {
  if (rows.length > limit) throw new Error(capacityError);
  const names = new Set(staged.filter(entry => entry.grant?.scope === scope).map(entry => entry.name));
  const batch = rows.map((row, index) => {
    try {
      const input = row.input(scope);
      if (names.has(input.name) && !row.uncertain) throw new Error("Use a different name for each secret.");
      names.add(input.name);
      return { row, input };
    } catch (error) {
      row.name.focus();
      throw new Error(rows.length === 1 ? error.message : `Secret ${index + 1}. ${error.message}`);
    }
  });
  for (const item of batch) item.input.value = item.row.value.value;
  return batch;
}

function uploadError(error, attached) {
  const prefix = attached ? `${attached} ${attached === 1 ? "secret" : "secrets"} attached. ` : "";
  const uncertain = error?.code === "stage_unresolved" || error?.code === "stage_mismatch";
  const reason = uncertain ? "The upload could not be confirmed." : "The secret could not be attached.";
  return { uncertain, text: `${prefix}${reason} Re-enter the remaining values to retry.` };
}

const availableScope = (scope, environmentAvailable) => scope === "environment" && !environmentAvailable ? "agent" : scope;

/** Open the only surface that handles live secret values. */
export function openSecretModal({ stage, onChange = () => {}, entries = defaultEntries, host = document.body,
  environmentAvailable = false, scope = "agent", mode } = {}) {
  if (typeof stage !== "function") throw new Error("Secret modal requires a stage action");
  let busy = false, dismissed = false, batch = [], attached = 0, index = 0;
  const rows = [];
  const initialCount = entries().length;
  const limit = () => {
    const retrying = new Set(rows.filter(row => row.uncertain).map(row => row.requestId));
    const occupied = entries().filter(entry => !retrying.has(entry.request_id)).length;
    return Math.max(0, MAX_SECRETS - Math.max(occupied, initialCount + attached));
  };

  const wipe = () => {
    for (const row of rows) row.wipe();
  };
  const retire = () => {
    dismissed = true;
    wipe();
    for (const { input } of batch) input.value = "";
  };
  const dismissMenus = (target, focus) => rows.map(row => row.expiry.dismiss(target, focus)).some(Boolean);
  const origin = host.ownerDocument.activeElement;
  const modal = openModal({
    dialogHtml: secretModalHtml({ mode, environmentAvailable, scope: availableScope(scope, environmentAvailable) }),
    scrimId: "secret-scrim", host, initialFocus: "#secret-key", trap: true, restoreFocus: () => origin,
    canDismiss() {
      if (busy || dismissMenus(null, true)) return false;
      retire();
      return true;
    },
    onClose: retire,
  });
  const { body } = modal;
  const list = body.querySelector("[data-secret-rows]");
  const add = body.querySelector("[data-secret-add]");
  const submitButton = body.querySelector("[data-secret-submit]");
  const cancel = body.querySelector("[data-secret-cancel]");
  const errorField = body.querySelector("[data-secret-error]");
  const allScope = body.querySelectorAll('[name="secret-scope"]');

  function setError(message) {
    errorField.textContent = message;
    errorField.hidden = !message;
  }

  function refresh() {
    cancel.disabled = busy;
    add.disabled = busy || rows.length >= limit();
    submitButton.disabled = busy || limit() === 0;
    submitButton.textContent = busy ? "Attaching…" : rows.length === 1 ? "Attach secret" : `Attach ${rows.length} secrets`;
    for (const field of allScope) field.disabled = busy || rows.some(row => row.uncertain);
    for (const [position, row] of rows.entries()) {
      row.element.setAttribute("aria-label", `Secret ${position + 1}`);
      row.lock(busy, rows.length > 1);
    }
  }

  function removeRow(row) {
    row.wipe();
    row.element.remove();
    rows.splice(rows.indexOf(row), 1);
  }

  function addRow(element) {
    const row = wireSecretRow(element);
    rows.push(row);
    row.remove.onclick = () => {
      removeRow(row);
      refresh();
      rows[0].name.focus();
    };
    return row;
  }

  addRow(list.firstElementChild);
  refresh();
  if (limit() === 0) setError(capacityError);
  add.onclick = () => {
    list.insertAdjacentHTML("beforeend", secretRowHtml(++index));
    const row = addRow(list.lastElementChild);
    refresh();
    row.name.focus();
  };

  body.addEventListener("click", event => dismissMenus(event.target, false));
  const dispose = () => {
    retire();
    return modal.close();
  };
  const close = () => busy ? null : dispose();
  cancel.onclick = close;

  async function attach(item) {
    let result;
    try {
      item.input.requestId = item.row.requestId ?? crypto.randomUUID();
      item.input.retry = item.row.uncertain;
      result = await stage(item.input);
      if (!result) throw new Error("No secret returned");
    } finally {
      item.input.value = "";
    }
    if (dismissed) return;
    attached += 1;
    removeRow(item.row);
  }

  async function attachBatch() {
    for (const item of batch) {
      if (dismissed) break;
      try {
        await attach(item);
      } catch (error) {
        if (!dismissed) {
          const failure = uploadError(error, attached);
          item.row.recoverWith(failure.uncertain ? item.input.requestId : undefined);
          setError(failure.text);
          return item.row;
        }
      }
    }
    return null;
  }

  async function submit() {
    if (busy || dismissed) return;
    setError("");
    const selectedScope = pickedScope(body, mode);
    try {
      batch = prepareBatch(rows, selectedScope, entries(), limit());
    } catch (error) {
      setError(`${error.message} Values were cleared. Re-enter all values to attach.`);
      return;
    } finally {
      wipe();
    }
    dismissMenus(null, false);
    busy = true;
    refresh();
    const before = attached;
    const failed = await attachBatch();
    for (const { input } of batch) input.value = "";
    batch = [];
    busy = false;
    if (dismissed) return;
    if (attached !== before) onChange();
    if (!failed) await dispose();
    else {
      refresh();
      failed.value.focus();
    }
  }

  submitButton.onclick = submit;
  body.addEventListener("keydown", event => {
    if (event.key !== "Enter" || !event.target.matches('[name="secret-value"], [name="secret-key"]')) return;
    event.preventDefault();
    void submit();
  });
  return { body, close, submit, dispose, get active() { return !dismissed; } };
}

/** Bind one conversation's metadata-only draft service to composer chrome. */
export function createSecretComposer({ service, onChange = () => {}, onError = () => {}, host = document.body, environmentAvailable = () => false } = {}) {
  if (!service || typeof service.stage !== "function" || typeof service.remove !== "function" || typeof service.entries !== "function") {
    throw new Error("Secret composer requires a draft service");
  }
  let modal = null;
  let disposed = false;
  const open = ({ scope = "agent" } = {}) => {
    if (disposed) return null;
    if (modal?.active) return modal;
    modal = openSecretModal({
      stage: (input) => service.stage(input),
      entries: () => service.entries(),
      environmentAvailable: environmentAvailable(),
      scope,
      onChange,
      host,
    });
    return modal;
  };
  const wire = (root) => {
    for (const button of root?.querySelectorAll?.("[data-secret-remove]") || []) {
      button.onclick = async () => {
        button.disabled = true;
        try {
          const revoked = await service.remove(button.dataset.secretRemove);
          if (!revoked) throw new Error("The secret could not be revoked");
          if (!disposed) onChange();
        } catch (error) {
          if (!disposed) {
            button.disabled = false;
            onError(error);
          }
        }
      };
    }
  };
  return Object.freeze({
    open,
    wire,
    chipsHtml: () => secretChipsHtml(service.entries()),
    entries: () => service.entries(),
    dispose() {
      disposed = true;
      modal?.dispose();
      modal = null;
    },
  });
}
