// The signed inventory is short-lived. Keep profile IDs and proposed origins
// inside the open editor, and get a fresh authorization for each operation.
import { isTailscaleHostname } from "./httpEndpoint.js";
import { httpsPrivacy } from "./deviceTransportSelection.js";
import { esc } from "./text.js";

export const disclosure = `<p>Use this only when the address leads straight to this computer, not through a proxy or tunnel. ${esc(httpsPrivacy)}</p>
  <p>Build learns this address, even if it’s private. Saving makes it available to Automatic on all your signed-in devices.</p>`;
export const verificationFailed = "The bridge couldn’t verify this setup. Check the address, certificate and listener, then test again.";
export const otherDevice = "This address is registered to a different device. Choose an address for this computer.";

const certificateWarnings = new Map([
  ["certificate_name", "The selected certificate doesn’t cover this domain or IP address. Check the address or choose a matching certificate."],
  ["certificate_expired", "A certificate in the selected chain has expired. Renew it on the bridge computer or choose another certificate."],
  ["certificate_untrusted", "The bridge doesn’t trust the selected certificate chain. Check for missing certificates. For a private authority, add its CA certificate to the profile with --ca. Each browser or phone must also trust that authority."],
]);

const problems = new Map([
  ["dns", "The bridge couldn’t find this name. Check the DNS settings on the bridge computer."],
  ["port", "Nothing answered at this address. Check that the bridge is listening."],
  ["tls", "The address answered, but the bridge couldn’t verify its certificate."],
  ["unreachable", "The bridge couldn’t reach this address. Check the network on the bridge computer."],
  ["listener", "The bridge couldn’t start its listener. Check whether another app is using it."],
  ["profile", "The bridge couldn’t load this certificate. Check its files and permissions on the computer."],
  ["changed", "The settings on the bridge changed. Read them again before saving."],
  ["tailscale_off", "Open Tailscale on the bridge computer and connect to your network."],
  ["tailscale_https", "In the Tailscale admin console, open DNS. Turn on MagicDNS and choose Enable HTTPS under HTTPS Certificates."],
  ["tailscale_permission", "The bridge needs permission to request Tailscale certificates. On Linux, ask an administrator to set TS_PERMIT_CERT_UID to the bridge user’s numeric ID for tailscaled and restart tailscaled. On Mac, run Tailscale and the bridge as the same user."],
  ["tailscale_failed", "The bridge couldn’t get the Tailscale details. Check that Tailscale is running and up to date on the bridge computer."],
  ["tailscale_pending", "The bridge is still getting the Tailscale certificate. This can take a few minutes. Try again soon to see the result."],
  ["tailscale_timeout", "Tailscale took too long to get a certificate. Check the internet connection on the bridge computer, then try again."],
  ["tailscale_changed", "This computer’s Tailscale address changed. Check the new name before requesting a certificate."],
]);

export function testWarning(reason, inventory) {
  if (reason === "in_use") {
    return "The bridge can’t test a different certificate while this listener is in use. Switch to another connection, disable this address, then edit and test it again.";
  }
  return (inventory.certificate_reasons === true && certificateWarnings.get(reason))
    || (inventory.published_addresses === true && problems.get(reason)) || verificationFailed;
}

export function browserWarning(origin) {
  const hint = isTailscaleHostname(new URL(origin).hostname)
    ? "Check that Tailscale is on." : "Check network access and certificate trust on this device.";
  return `The bridge verified the address, but this browser can’t reach it. ${hint} You can save it for other devices.`;
}

export function testAddress(view, inventory, draft) {
  const request = { action: "test", ...draft };
  if (inventory.certificate_reasons === true) request.certificate_reasons = true;
  if (inventory.published_addresses === true) request.diagnostics = true;
  return view.call(request, "test");
}

export function inUseBy(profile, addresses, currentId) {
  // Newer bridges include overlapping listeners and disabled reservations.
  const owners = profile.used_by ?? addresses.filter((row) => row.profile_id === profile.id).map((row) => row.id);
  return owners.filter((id) => id !== currentId).map((id) =>
    addresses.find((row) => row.id === id)?.origin ?? "another address");
}

function correction(profile, addresses, url) {
  const matches = addresses.filter((row) => new URL(row.origin).hostname === url.hostname);
  if (!matches.length) return { action: "Test and save" };
  const edit = matches.find((row) => profile && row.profile_id === profile.id) ?? (matches.length === 1 && matches[0]);
  if (!edit) return { note: "Choose an entry in Manage addresses to change its port." };
  const before = new URL(edit.origin).port || "443";
  return { edit, action: `Change port ${before} to ${url.port || "443"}${edit.enabled ? "" : " and enable"}` };
}

function proposal(origin, profile, addresses) {
  const saved = addresses.find((row) => row.origin === origin);
  if (saved) return { origin, profile, saved, note: saved.enabled ? "Added" : "Added · Disabled" };
  const change = correction(profile, addresses, new URL(origin));
  const owners = profile && inUseBy(profile, addresses, change.edit?.id);
  if (owners?.length) return { origin, profile, note: "Listener in use by " + owners.join(", ") };
  return { origin, profile, ...change };
}

function profileChoices(profiles, addresses) {
  const choices = new Map();
  for (const profile of profiles) {
    for (const origin of profile.origins ?? []) {
      const choice = proposal(origin, profile, addresses);
      if (!choices.has(origin) || !choices.get(origin).action) choices.set(origin, choice);
    }
  }
  return choices;
}

function proposals({ profiles, addresses, tailscale }) {
  const choices = profileChoices(profiles, addresses);
  // A renewal offer is never permission to add a route, even if stale.
  if (tailscale?.origin && !tailscale.renew_id && !choices.has(tailscale.origin)) {
    choices.set(tailscale.origin, proposal(tailscale.origin, null, addresses));
  }
  for (const row of addresses) {
    if (!choices.has(row.origin) && (row.managed || row.id === tailscale?.renew_id)) {
      choices.set(row.origin, proposal(row.origin, null, addresses));
    }
  }
  return [...choices.values()];
}

function mayRenew(row, tailscale) {
  return row?.enabled && !row.managed && tailscale?.renew_id && tailscale.renew_id === row.id
    && tailscale.origin === row.origin && tailscale.bind;
}

export function renewalHtml(row, tailscale, primary = false) {
  if (!row?.enabled) return "";
  if (row.managed === true) return '<p class="sub">Automatic renewal is on</p>';
  if (!mayRenew(row, tailscale)) return "";
  return `<div class="direct-renewal">
    <p>Requesting a Tailscale certificate makes this computer’s full name public.</p>
    <p>The bridge will replace the certificate it serves, keep your original files and renew the new certificate automatically. Devices may need to reconnect.</p>
    <button type="button" class="btn${primary ? " primary" : ""}" data-direct-renew>Turn on automatic renewal</button>
  </div>`;
}

export function bindRenewal(view, inventory) {
  const button = view.content.querySelector("[data-direct-renew]");
  if (!button) return;
  const { origin, bind, renew_id } = inventory.tailscale;
  button.onclick = () => {
    if (view.busy || button.disabled) return;
    button.disabled = true;
    void view.write({ action: "tailscale", revision: inventory.revision, origin, bind, renew_id, accept_public_name: true }, inventory);
  };
}

function suggestionHtml({ origin, profile, action, note, saved }, index, primary, tailscale) {
  const request = !profile && action;
  const label = request ? "Get certificate, " + action.toLowerCase() : action;
  return `<div class="direct-address direct-suggestion">
    <span class="sub">${esc(profile?.label ?? "Tailscale · Found on this computer")}</span>
    <strong>${esc(new URL(origin).host)}</strong>
    ${request ? "<p>Requesting a certificate makes this computer’s full name public. The bridge will renew it automatically.</p>" : ""}
    ${note ? `<p class="sub">${esc(note)}</p>` : ""}
    ${renewalHtml(saved, tailscale, primary)}
    ${action ? `<button type="button" class="btn${primary ? " primary" : ""}" data-direct-suggest="${index}">${esc(label)}</button>` : ""}
    <p role="status" data-direct-result></p>
  </div>`;
}

function saveDraft(view, draft) {
  if (view.registeredElsewhere(draft.origin)) return view.problem(otherDevice);
  return view.write({ action: draft.id ? "edit" : "add", ...draft, accept_direct: true });
}

async function verifySuggestion(view, inventory, choice, button) {
  const { origin, profile, edit } = choice;
  const result = button.parentElement.querySelector("[data-direct-result]");
  const draft = { origin, revision: inventory.revision, profile_id: profile.id, ...(edit && { id: edit.id }) };
  result.textContent = "Checking the address from the bridge and this browser…";
  const response = await testAddress(view, inventory, draft);
  result.textContent = "";
  if (!response) return;
  if (response.reason === "changed") {
    view.content.replaceChildren();
    return view.problem(testWarning(response.reason, inventory));
  }
  if (response.reason !== undefined || response.ok !== true) {
    result.textContent = testWarning(response.reason, inventory);
    button.textContent = "Try again";
    return;
  }
  if (response.browser === true) return saveDraft(view, draft);
  result.textContent = browserWarning(origin);
  button.textContent = "Try again";
  const save = document.createElement("button");
  save.className = "btn";
  save.textContent = "Save for other devices";
  save.dataset.directSave = "";
  save.onclick = () => saveDraft(view, draft);
  result.after(save);
}

async function choose(view, inventory, choice, button, manual) {
  if (view.registeredElsewhere(choice.origin)) return view.problem(otherDevice);
  if (choice.profile) return verifySuggestion(view, inventory, choice, button);
  const { origin, bind } = inventory.tailscale;
  const fresh = await view.call({ action: "tailscale", revision: inventory.revision, origin, bind, accept_public_name: true }, "tailscale");
  if (!fresh) return;
  if (fresh.reason) {
    view.content.replaceChildren();
    return view.problem(testWarning(fresh.reason, inventory));
  }
  // Provisioning changed the revision. Retrying must never issue another
  // certificate or silently test a different name or listener.
  const updated = showSuggestions(view, fresh, manual);
  const index = updated.findIndex((row) => row.origin === origin && row.profile?.bind === bind && row.action);
  if (index < 0) return view.problem(problems.get("tailscale_changed"));
  return verifySuggestion(view, fresh, updated[index], view.content.querySelector(`[data-direct-suggest="${index}"]`));
}

export function showSuggestions(view, inventory, manual) {
  const choices = proposals(inventory);
  const first = choices.findIndex((choice) => choice.action || mayRenew(choice.saved, inventory.tailscale));
  view.content.innerHTML = `<div class="direct-intro">${disclosure}</div>
    ${choices.map((choice, index) => suggestionHtml(choice, index, index === first, inventory.tailscale)).join("")}
    ${!choices.length && inventory.profiles.length ? "<p>Enter an address for a wildcard certificate or a forwarded port.</p>" : ""}
    <button type="button" class="btn" data-direct-manual>Enter an address</button>`;
  bindRenewal(view, inventory);
  if (inventory.tailscale?.reason) view.problem(testWarning(inventory.tailscale.reason, inventory));
  view.content.querySelector("[data-direct-manual]").onclick = () => manual(view, inventory);
  for (const button of view.content.querySelectorAll("[data-direct-suggest]")) {
    button.onclick = async () => {
      view.content.querySelector("[data-direct-save]")?.remove();
      await choose(view, inventory, choices[button.dataset.directSuggest], button, manual);
    };
  }
  return choices;
}
