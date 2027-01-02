// A short-lived draft. The signed listing supplies the only certificate and
// bind choices. Neither the draft nor the authorization goes into storage.
import { canonicalBridgeOrigin } from "./httpEndpoint.js";
import { confirmAction } from "./confirm.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { esc } from "./text.js";
import {
  bindRenewal, browserWarning, disclosure, inUseBy, otherDevice, renewalHtml, showSuggestions, testAddress, testWarning, verificationFailed,
} from "./directHttpsSuggestions.js";
import "../styles/directHttps.css";

const profileCommand = `<code class="direct-profile-command"><span>build-bridge</span> connections profile add</code>`;
const ipv6Hint = "Use a domain name that points to this IPv6 address.";
const badHost = "Enter a domain name or IPv4 address without a scheme, port or path.";
const fields = `<div class="direct-fields">
  <label>Domain or IPv4<input name="host" placeholder="desk.example.com" autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
  <label>Port<input name="port" inputmode="numeric" maxlength="5" autocomplete="off" autocapitalize="off" required></label>
</div>
<p class="sub">A domain name is recommended. Your browser may ask for local network access.</p>
<label>Bridge certificate and listener<select name="profile" required></select></label>
<p class="sub" data-direct-bind></p>
<div class="sub" data-direct-occupied></div>
<div class="direct-disclosure">
  <strong data-direct-origin></strong>
  ${disclosure}
</div>`;

const warnings = {
  list: "Connect to this device and check that its bridge supports Direct HTTPS setup. Then try again.",
  test: verificationFailed,
  tailscale: "Couldn’t confirm whether the bridge got a certificate. Check the available addresses before trying again.",
  write: "Couldn’t confirm the change. Check the addresses on the bridge before trying again.",
};

const setupErrors = new Map([
  ["disconnected", "Connect to this device before setting up Direct HTTPS."],
  ["unsupported", "Update the bridge on this device to set up Direct HTTPS."],
  ["ownership", "Build couldn’t confirm ownership. Sign in with this computer’s owner account."],
  ["timeout", "The bridge didn’t answer in time. Check your connection to this computer."],
  ["unavailable", "The bridge couldn’t open its HTTPS settings. Check that the bridge is running and up to date."],
]);

export function directOrigin(input, port) {
  const host = input.trim();
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("Enter a port from 1 to 65535.");
  if (host.includes("[") || host.split(":").length > 2) throw new Error(ipv6Hint);
  if (!host || /[:/?#@%\\\s]/u.test(host)) throw new Error(badHost);
  let origin;
  try { origin = canonicalBridgeOrigin(`https://${host}:${port}`); }
  catch { throw new Error(badHost); }
  const domain = new URL(origin).hostname;
  if (domain.length > 253 || domain.split(".").some((part) =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) throw new Error(badHost);
  return origin;
}

function inventoryHtml({ addresses, tailscale }) {
  if (!addresses.length) return '<p>No saved addresses on this bridge.</p>';
  return addresses.map((row, index) => `<div class="direct-address" data-address="${index}">
    <strong>${esc(row.origin)}</strong>
    <span class="sub">${row.enabled ? "Enabled" : "Disabled"}</span>
    ${renewalHtml(row, tailscale, true)}
    <div class="connection-actions">
      <button class="btn" data-direct-edit>${row.enabled ? "Edit" : "Edit and enable"}</button>
      ${row.enabled ? '<button class="btn" data-direct-disable>Disable</button>' : ""}
      <button class="btn" data-direct-remove>Remove</button>
    </div>
  </div>`).join("");
}

function removal(action, row, last, view) {
  const verb = action === "remove" ? "Remove" : "Disable";
  const active = view.activeOrigin() === row.origin;
  const impact = active
    ? "You’re using this address right now. Your connection and any others using this address will close."
    : "This affects every signed-in device. Connections using this address will close.";
  const intro = last && row.enabled
    ? impact + " This is the last enabled HTTPS address. You can restore access on the computer with build-bridge connections."
    : impact;
  return confirmAction({ title: verb + " " + row.origin + "?", intro, danger: true, confirmLabel: verb, scrollable: true }, { signal: view.signal });
}

function populateProfiles(form, { profiles, addresses }, address) {
  const { profile } = form.elements;
  const occupied = form.querySelector("[data-direct-occupied]");
  const reserved = new Map();
  for (const entry of profiles) {
    const owners = inUseBy(entry, addresses, address?.id);
    const option = new Option(entry.label, entry.id);
    if (owners.length) {
      option.disabled = true;
      const reason = "In use by " + owners.join(", ");
      option.text += " · " + reason;
      reserved.set(reason, [...(reserved.get(reason) ?? []), entry.label]);
    }
    profile.add(option);
  }
  // The selected value is the only visible option on a closed native picker.
  for (const [reason, labels] of reserved) {
    const note = document.createElement("p");
    note.textContent = labels.join(", ") + " · " + reason;
    occupied.append(note);
  }
  const available = [...profile.options].filter((option) => !option.disabled);
  if (available.length) {
    profile.value = available.find((option) => option.value === address?.profile_id)?.value ?? available[0].value;
    return;
  }
  profile.add(new Option("No available listeners", ""));
  profile.selectedIndex = profile.options.length - 1;
  form.querySelector("[data-direct-test]").disabled = true;
  form.querySelector("fieldset").disabled = true;
  form.querySelector("[data-direct-bind]").innerHTML =
    `All listeners are in use. To add another, run this command on the bridge computer.
    ${profileCommand}`;
}

function prepareFields(form, inventory, address) {
  const { host, port, profile } = form.elements;
  if (address) {
    const parsed = new URL(address.origin);
    host.value = parsed.hostname;
    port.value = parsed.port || "443";
  }
  populateProfiles(form, inventory, address);
  let selected = address && profile.value;
  const update = () => {
    if (form.querySelector("fieldset").disabled) return;
    const chosen = inventory.profiles.find((row) => row.id === profile.value);
    if (chosen && selected !== profile.value) {
      selected = profile.value;
      port.value = chosen.bind.split(":").at(-1);
    }
    form.querySelector("[data-direct-bind]").textContent = chosen ? "Listens on " + chosen.bind : "Choose a certificate.";
    const preview = form.querySelector("[data-direct-origin]");
    try { preview.textContent = directOrigin(host.value, port.value); }
    catch (error) {
      preview.textContent = "";
      if (error.message === ipv6Hint) form.querySelector("[data-direct-result]").textContent = ipv6Hint;
    }
  };
  update();
  return update;
}

function draft(form, revision, address) {
  const { host, port, profile } = form.elements;
  if (!profile.value || profile.selectedOptions[0].disabled) throw new Error("Choose an available certificate.");
  return { revision, origin: directOrigin(host.value, port.value), profile_id: profile.value, ...(address && { id: address.id }) };
}

function allowOverride(inventory, address, origin) {
  if (address?.origin === origin || inventory.tailscale?.origin === origin) return false;
  return !inventory.profiles.some((entry) => entry.origins?.includes(origin));
}

function manualWarning(inventory, request) {
  const profile = inventory.profiles.find((row) => row.id === request.profile_id);
  const listener = profile.bind.split(":").at(-1);
  const port = new URL(request.origin).port || "443";
  const mismatch = listener !== port ? `The bridge listens on port ${listener}. Check that your router forwards port ${port} to it. ` : "";
  return mismatch + "The bridge couldn’t reach this address. Only save it if you’ve verified the forwarding from another network. You can’t use this address until the bridge answers there.";
}

function manualResult(inventory, request, response) {
  if (!response.ok) return [manualWarning(inventory, request), "Save anyway"];
  if (response.browser === false) return [browserWarning(request.origin), "Save for other devices"];
  return ["The certificate matches and the bridge verified the address.", "Save"];
}

function addAddress(view, inventory) {
  if (!inventory.profiles.length && inventory.tailscale?.reason) {
    return view.problem(testWarning(inventory.tailscale.reason, inventory));
  }
  if (inventory.published_addresses === true && (inventory.profiles.length || inventory.tailscale)) {
    showSuggestions(view, inventory, editAddress);
  } else {
    editAddress(view, inventory);
  }
}

function editAddress(view, inventory, address) {
  const { profiles, revision } = inventory;
  view.clearProblem();
  view.title(address ? "Edit Direct HTTPS" : "Add Direct HTTPS");
  if (!profiles.length) {
    view.content.innerHTML = `<p>No certificates are available for setup.</p>
      <p class="sub">Run this command on the bridge computer to register a certificate and listening address, then reopen this screen.
      ${profileCommand}</p>`;
    return;
  }
  view.content.innerHTML = `<form novalidate><fieldset>${fields}</fieldset>
    <p role="status" data-direct-result></p>
    <div class="connection-actions">
      <button class="btn primary" type="submit" data-direct-test>Test address</button>
      <button class="btn" type="button" data-direct-save disabled>Save</button>
    </div></form>`;
  const form = view.content.querySelector("form");
  const update = prepareFields(form, inventory, address);
  const save = form.querySelector("[data-direct-save]");
  const test = form.querySelector("[data-direct-test]");
  const result = form.querySelector("[data-direct-result]");
  const inputs = form.querySelector("fieldset");
  let tested = null;
  let draftVersion = 0;
  const reset = () => {
    draftVersion++;
    tested = null;
    save.disabled = true;
    save.textContent = "Save";
    test.textContent = "Test address";
    test.classList.add("primary");
    save.classList.remove("primary");
    view.clearProblem();
    result.textContent = "";
    update();
  };
  const conflict = (origin) => {
    if (!view.registeredElsewhere(origin)) return false;
    reset();
    result.textContent = otherDevice;
    return true;
  };

  const showResult = (request, response) => {
    if (!response) return;
    if (response.reason === "changed") {
      inputs.disabled = test.disabled = true;
      return view.problem(testWarning(response.reason, inventory));
    }
    test.textContent = "Try again";
    if (response.reason !== undefined || typeof response.ok !== "boolean") {
      result.textContent = testWarning(response.reason, inventory);
      return;
    }
    if (conflict(request.origin)) return;
    if (!response.ok && !allowOverride(inventory, address, request.origin)) {
      result.textContent = verificationFailed;
      return;
    }
    [result.textContent, save.textContent] = manualResult(inventory, request, response);
    const reachable = response.ok && response.browser !== false;
    test.classList.toggle("primary", !reachable);
    save.classList.toggle("primary", reachable);
    tested = request;
    save.disabled = false;
  };
  form.oninput = reset;
  form.elements.profile.onchange = reset;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (test.disabled) return;
    reset();
    const version = draftVersion;
    let request;
    try { request = draft(form, revision, address); }
    catch (error) { result.textContent = error.message; return; }
    test.disabled = inputs.disabled = true;
    result.textContent = "Checking the certificate and address…";
    const response = await testAddress(view, inventory, request);
    test.disabled = inputs.disabled = false;
    result.textContent = "";
    if (draftVersion !== version) return;
    showResult(request, response);
  };
  save.onclick = () => {
    if (!tested || save.disabled) return;
    if (conflict(tested.origin)) return;
    save.disabled = inputs.disabled = test.disabled = true;
    result.textContent = "";
    void view.write({ action: address ? "edit" : "add", ...tested, accept_direct: true });
  };
  form.elements.host.focus();
}

function manageAddresses(view, inventory) {
  const { addresses, revision } = inventory;
  view.content.innerHTML = inventoryHtml(inventory);
  bindRenewal(view, inventory);
  view.content.onclick = async (event) => {
    const button = event.target.closest("[data-direct-edit], [data-direct-disable], [data-direct-remove]");
    const group = button?.closest("[data-address]");
    if (!group || view.busy) return;
    const row = addresses[Number(group.dataset.address)];
    if (button.hasAttribute("data-direct-edit")) {
      view.content.onclick = null;
      editAddress(view, inventory, row);
      return;
    }
    const action = button.hasAttribute("data-direct-disable") ? "disable" : "remove";
    const last = !addresses.some((other) => other !== row && other.enabled);
    if (!await removal(action, row, last, view)) return;
    await view.write({ action, revision, id: row.id, confirm_last_route: last });
  };
}

function renewalConfirmed(list, request) {
  return list.revision > request.revision && list.addresses?.some((row) =>
    row.id === request.renew_id && row.origin === request.origin && row.enabled && row.managed === true);
}

function openEditor({ trigger, title, current, request, didSave, done, activeOrigin, registeredElsewhere }) {
  const controller = new AbortController();
  const modal = openModal({
    dialogHtml: modalDialogHtml(`<header><h3>${title}</h3><button type="button" class="btn" data-direct-close>Cancel</button></header>
      <div data-direct-content></div><p data-direct-status role="status"></p>
      <button type="button" class="btn" data-direct-retry hidden>Try again</button>`, { className: "direct-editor" }),
    trap: true, restoreFocus: () => trigger, dismissOnBackdrop: false,
    onClosing: () => { controller.abort(); done(); },
  });
  const status = modal.body.querySelector("[data-direct-status]");
  const retry = modal.body.querySelector("[data-direct-retry]");
  modal.body.querySelector("[data-direct-close]").onclick = modal.close;
  const view = {
    signal: controller.signal, close: modal.close, busy: false, activeOrigin, registeredElsewhere, retry,
    title(text) {
      modal.body.querySelector("[data-direct-close]").textContent = text === "Manage HTTPS addresses" ? "Close" : "Cancel";
      modal.body.querySelector("h3").textContent = text;
      modal.body.setAttribute("aria-label", text);
    },
    content: modal.body.querySelector("[data-direct-content]"),
    clearProblem() {
      status.textContent = "";
      retry.hidden = true;
    },
    problem(message) {
      status.textContent = message;
      retry.hidden = false;
    },
    async list(render) {
      view.title(title);
      view.content.onclick = null;
      view.content.replaceChildren();
      const inventory = await view.call({ action: "list" }, "list");
      if (inventory) render(view, inventory);
    },
    failed(stage, error) {
      const uncertain = stage === "write" || stage === "tailscale";
      if (uncertain) view.content.replaceChildren();
      const detail = setupErrors.get(error?.code);
      view.problem(uncertain ? [detail, warnings[stage]].filter(Boolean).join(" ") : detail || warnings[stage]);
      if (stage === "test" && view.content.querySelector("[data-direct-test]")) {
        retry.hidden = true;
        view.content.querySelector("[data-direct-test]").textContent = "Try again";
      }
    },
    async call(payload, stage) {
      if (view.busy || view.signal.aborted || !current()) return null;
      view.busy = true;
      view.content.inert = true;
      view.clearProblem();
      status.textContent = { write: "Saving…", list: "Reading bridge settings…", tailscale: "Requesting a certificate… This can take a few minutes." }[stage] || "";
      try {
        const result = await request(payload, { signal: view.signal });
        status.textContent = "";
        return current() && !view.signal.aborted ? result : null;
      } catch (error) {
        view.failed(stage, error);
        return null;
      } finally {
        view.content.inert = false;
        view.busy = false;
      }
    },
    async write(payload, inventory) {
      const renewal = payload.action === "tailscale";
      const saved = await view.call(payload, renewal ? "tailscale" : "write");
      if (!saved) return;
      if (saved.reason !== undefined || (renewal && !renewalConfirmed(saved, payload))) {
        view.content.replaceChildren();
        return view.problem(saved.reason !== undefined ? testWarning(saved.reason, inventory ?? {}) : warnings.write);
      }
      modal.close();
      didSave(renewal);
    },
  };
  return view;
}

export function mountDirectHttpsEditor(host, deviceId, { setup, refresh, scope, registeredElsewhere = () => false, activeOrigin = () => null }) {
  host.innerHTML = `<button type="button" class="btn" data-direct-add>Add Direct HTTPS</button>
    <button type="button" class="btn" data-direct-manage>Manage addresses</button>
    <span class="sub" role="status"></span>`;
  const add = host.querySelector("[data-direct-add]");
  const manage = host.querySelector("[data-direct-manage]");
  const notice = host.querySelector("[role=status]");
  let view;
  let pairing;
  const current = () => pairing && pairing === scope();
  const didSave = (renewal) => {
    notice.textContent = renewal ? "Automatic renewal is on. Devices may need to reconnect."
      : "Saved on the bridge. The picker will update after registration.";
    void refresh();
  };
  const open = async (trigger, title, render) => {
    if (view || !scope()) return;
    pairing = scope();
    notice.textContent = "";
    const dialog = openEditor({
      trigger, title, current, didSave, activeOrigin, registeredElsewhere, done: () => { view = null; },
      request: (data, options) => setup(deviceId, data, options),
    });
    view = dialog;
    dialog.retry.onclick = () => dialog.list(render);
    await dialog.list(render);
  };
  add.onclick = () => open(add, "Add Direct HTTPS", addAddress);
  manage.onclick = () => open(manage, "Manage HTTPS addresses", manageAddresses);
  const close = () => view?.close();
  const paint = () => {
    host.hidden = !scope();
    if (!current()) close();
  };
  paint();
  return { paint, close, dispose: close };
}
