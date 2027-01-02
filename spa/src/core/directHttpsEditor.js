// A short-lived draft. The signed listing supplies the only certificate and
// bind choices. Neither the draft nor the authorization goes into storage.
import { httpsPrivacy } from "./deviceTransportSelection.js";
import { canonicalBridgeOrigin } from "./httpEndpoint.js";
import { confirmAction } from "./confirm.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { esc } from "./text.js";
import "../styles/directHttps.css";

const profileCommand = `<code class="direct-profile-command"><span>build-bridge</span> connections profile add</code>`;
const ipv6Hint = "Use a domain name that points to this IPv6 address.";
const badHost = "Enter a domain name or IPv4 address without a scheme, port or path.";
const fields = `<div class="direct-fields">
  <label>Domain or IPv4<input name="host" placeholder="desk.example.com" autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
  <label>Port<input name="port" value="443" inputmode="numeric" maxlength="5" autocomplete="off" autocapitalize="off" required></label>
</div>
<p class="sub">A domain name is recommended. Your browser may ask for local network access.</p>
<label>Bridge certificate and listener<select name="profile" required></select></label>
<p class="sub" data-direct-bind></p>
<div class="sub" data-direct-occupied></div>
<div class="direct-disclosure">
  <strong data-direct-origin></strong>
  <p>Use this only when the address leads straight to this computer, not through a proxy or tunnel. ${esc(httpsPrivacy)}</p>
  <p>Build learns this address, even if it’s private. Saving makes it available to Automatic on all your signed-in devices.</p>
</div>`;

const warnings = {
  list: "Connect to this device and check that its bridge supports Direct HTTPS setup. Then try again.",
  test: "The bridge couldn’t verify this setup. Check the address, certificate and listener, then test again.",
  write: "Couldn’t confirm the change. Check the addresses on the bridge before trying again.",
};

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

function inventoryHtml(addresses) {
  if (!addresses.length) return '<p>No saved addresses on this bridge.</p>';
  return addresses.map((row, index) => `<div class="direct-address" data-address="${index}">
    <strong>${esc(row.origin)}</strong>
    <span class="sub">${row.enabled ? "Enabled" : "Disabled"}</span>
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

function inUseBy(profile, addresses, currentId) {
  // Older bridges list only the exact profile. Newer bridges also tell us
  // about wildcard listeners and other certificates on the same port.
  const owners = profile.used_by ?? addresses.filter((row) => row.profile_id === profile.id).map((row) => row.id);
  return owners.filter((id) => id !== currentId).map((id) =>
    addresses.find((row) => row.id === id)?.origin ?? "another address");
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
  const update = () => {
    if (form.querySelector("fieldset").disabled) return;
    const chosen = inventory.profiles.find((row) => row.id === profile.value);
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

const certificateWarnings = new Map([
  ["certificate_name", "The selected certificate doesn’t cover this domain or IP address. Check the address or choose a matching certificate."],
  ["certificate_expired", "A certificate in the selected chain has expired. Renew it on the bridge computer or choose another certificate."],
  ["certificate_untrusted", "The bridge doesn’t trust the selected certificate chain. Check for missing certificates. For a private authority, add its CA certificate to the profile with --ca. Each browser or phone must also trust that authority."],
]);

function testWarning(reason, diagnostics) {
  if (reason === "in_use") {
    return "The bridge can’t test a different certificate while this listener is in use. Switch to another connection, disable this address, then edit and test it again.";
  }
  return (diagnostics && certificateWarnings.get(reason)) || warnings.test;
}

function editAddress(view, inventory, address) {
  const { profiles, revision } = inventory;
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
      <button class="btn" type="submit" data-direct-test>Test address</button>
      <button class="btn primary" type="button" data-direct-save disabled>Save</button>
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
    result.textContent = "";
    update();
  };
  const conflict = (origin) => {
    if (!view.registeredElsewhere(origin)) return false;
    reset();
    result.textContent = "This address is registered to a different device. Check the domain or IP address and port for this device.";
    return true;
  };
  const diagnostics = inventory.certificate_reasons === true;
  const showResult = (request, response) => {
    if (!response) return;
    if (response.reason !== undefined || typeof response.ok !== "boolean") {
      result.textContent = testWarning(response.reason, diagnostics);
      return;
    }
    if (!response.ok && conflict(request.origin)) return;
    result.textContent = response.ok
      ? "The certificate matches and the bridge verified the address."
      : "Build couldn’t confirm that this address reaches this device. You can save it now, but you can’t use this address until the bridge answers there.";
    save.textContent = response.ok ? "Save" : "Save anyway";
    tested = { request, verified: response.ok };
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
    const testRequest = { action: "test", ...request };
    if (diagnostics) testRequest.certificate_reasons = true;
    const response = await view.call(testRequest, "test");
    test.disabled = inputs.disabled = false;
    result.textContent = "";
    if (draftVersion !== version) return;
    showResult(request, response);
  };
  save.onclick = () => {
    if (!tested || save.disabled) return;
    if (!tested.verified && conflict(tested.request.origin)) return;
    save.disabled = inputs.disabled = test.disabled = true;
    result.textContent = "";
    void view.write({ action: address ? "edit" : "add", ...tested.request, accept_direct: true });
  };
  form.elements.host.focus();
}

function manageAddresses(view, inventory) {
  const { addresses, revision } = inventory;
  view.content.innerHTML = inventoryHtml(addresses);
  view.content.onclick = async (event) => {
    const button = event.target.closest("button");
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

function openEditor({ trigger, title, current, request, didSave, done, activeOrigin, registeredElsewhere }) {
  const controller = new AbortController();
  const modal = openModal({
    dialogHtml: modalDialogHtml(`<header><h3>${title}</h3><button type="button" class="btn" data-direct-close>Cancel</button></header>
      <div data-direct-content></div><p data-direct-status role="status">Reading bridge settings…</p>`, { className: "direct-editor" }),
    trap: true, restoreFocus: () => trigger, dismissOnBackdrop: false,
    onClosing: () => { controller.abort(); done(); },
  });
  const status = modal.body.querySelector("[data-direct-status]");
  modal.body.querySelector("[data-direct-close]").onclick = modal.close;
  const view = {
    signal: controller.signal, close: modal.close, busy: false, activeOrigin, registeredElsewhere,
    title(text) {
      modal.body.querySelector("[data-direct-close]").textContent = text === "Manage HTTPS addresses" ? "Close" : "Cancel";
      modal.body.querySelector("h3").textContent = text;
      modal.body.setAttribute("aria-label", text);
    },
    content: modal.body.querySelector("[data-direct-content]"),
    async call(payload, stage) {
      if (view.busy || view.signal.aborted || !current()) return null;
      view.busy = true;
      status.textContent = stage === "write" ? "Saving…" : "";
      try {
        const result = await request(payload, { signal: view.signal });
        return current() && !view.signal.aborted ? result : null;
      } catch {
        status.textContent = warnings[stage];
        return null;
      } finally {
        view.busy = false;
      }
    },
    async write(payload) {
      const saved = await view.call(payload, "write");
      if (saved) {
        modal.close();
        didSave();
      }
    },
  };
  view.title(title);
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
  const didSave = () => {
    notice.textContent = "Saved on the bridge. The picker will update after registration.";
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
    const inventory = await dialog.call({ action: "list" }, "list");
    if (inventory) render(dialog, inventory);
  };
  add.onclick = () => open(add, "Add Direct HTTPS", editAddress);
  manage.onclick = () => open(manage, "Manage HTTPS addresses", manageAddresses);
  const close = () => view?.close();
  const paint = () => {
    host.hidden = !scope();
    if (!current()) close();
  };
  paint();
  return { paint, close, dispose: close };
}
