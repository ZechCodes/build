import { dynamicDiscoveryNote, dynamicModelIssue, dynamicModelProviderId, dynamicProviderRemedy } from "./dynamicModelCatalog.js";
import { scopeFor } from "./cacheScope.js";
import { fieldTraits } from "./fieldTraits.js";
import { mergeCachedRecordsTogether } from "./localCache.js";
import { retryModelCatalog } from "./modelCatalog.js";
import { watchSettingsRecord } from "./settingsRecords.js";
import { esc } from "./text.js";
import "../styles/dynamicModelPicker.css";

const TAG = "dynamic-model-picker";
const RECENT_LIMIT = 5;
const mounted = new WeakSet();
const recentAddress = (picker) => ({ deviceId: picker.dataset.device, entityId: picker.dataset.harness, kind: "model-recents" });

const connectedFirst = { signed_in: 0, not_required: 1, unknown: 2, signed_out: 3 };
const providerRank = (provider) => provider.availability === "unavailable" ? 4 : connectedFirst[provider.auth] ?? 2;

function groupLabel(provider) {
  if (provider.auth === "signed_out") return `${provider.label} · Sign-in required`;
  if (provider.availability === "unavailable") return `${provider.label} · Unavailable`;
  if (provider.auth === "not_required") return `${provider.label} · Free or local`;
  if (provider.auth === "signed_in") return `${provider.label} · Signed in`;
  return provider.label;
}

function optionsHtml(offer, selected) {
  const groups = offer.dynamic.upstream.toSorted((a, b) => providerRank(a) - providerRank(b));
  const groupHtml = (provider) => {
    const remedy = dynamicProviderRemedy(offer.id, provider);
    const options = (provider.models || []).map(({ id, label }) =>
      `<option value="${esc(id)}"${id === selected ? " selected" : ""}${remedy ? " disabled" : ""}>${esc(label)}</option>`).join("");
    return `<optgroup label="${esc(groupLabel(provider))}" data-provider="${esc(provider.id)}" data-remedy="${esc(remedy)}">${options}</optgroup>`;
  };
  const defaultOption = `<option value=""${selected ? "" : " selected"}>Harness default</option>`;
  const missing = selected && !offer.models.some(({ id }) => id === selected)
    ? `<option value="${esc(selected)}" selected data-manual>${esc(selected)}</option>`
    : "";
  return defaultOption + missing + groups.map(groupHtml).join("");
}

export function dynamicModelPickerHtml(offer, selected, { id, label = "Model", selectAttributes = "" }) {
  const status = dynamicDiscoveryNote(offer);
  const issue = dynamicModelIssue(offer, selected || "");
  return `<${TAG} data-device="${esc(offer.deviceId)}" data-harness="${esc(offer.id)}"
      data-missing="${esc(dynamicModelIssue(offer, "/"))}">
    <input type="search" ${fieldTraits("search")} placeholder="Search models or enter an exact ID"
      aria-label="Search models or enter an exact ID" aria-controls="${esc(id)}">
    <select id="${esc(id)}" aria-label="${esc(label)}" aria-describedby="${esc(id)}-status" ${selectAttributes}>${optionsHtml(offer, selected)}</select>
    <button type="button" class="btn mini" data-exact-model hidden>Use exact ID</button>
    <div class="model-update-note" id="${esc(id)}-status" role="status">
      <div data-model-issue>${esc(issue)}</div>
      <div data-model-status>${esc(status === issue ? "" : status)}</div>
      <div data-model-match></div>
    </div>
    <div class="dynamic-model-picker-actions">
      <button type="button" class="btn mini" data-model-refresh${offer.deviceId ? "" : " hidden"}>Refresh models</button>
      ${providerHelpHtml(offer)}
    </div>
  </${TAG}>`;
}

export function replaceModelPickerContents(host, html) {
  const active = host.ownerDocument.activeElement;
  const keepFocus = host.contains(active);
  const focusIndex = [...host.querySelectorAll("input,select,button,summary")].indexOf(active);
  const previousSearches = searchValues(host);
  host.innerHTML = html;
  restoreSearches(host, previousSearches);
  if (keepFocus && focusIndex >= 0) {
    const replacement = host.querySelectorAll("input,select,button,summary")[focusIndex];
    replacement?.focus({ preventScroll: true });
  }
}

const searchKey = (input) => {
  const { device, harness } = input.closest(TAG).dataset;
  return JSON.stringify([device, harness, input.getAttribute("aria-controls")]);
};

function searchValues(host) {
  return new Map([...host.querySelectorAll(`${TAG} input`)].map((input) => [searchKey(input), input.value]));
}

function restoreSearches(host, values) {
  for (const input of host.querySelectorAll(`${TAG} input`)) {
    if (!values.get(searchKey(input))) continue;
    input.value = values.get(searchKey(input));
    input.dispatchEvent(new Event("input"));
  }
}

function providerHelpHtml(offer) {
  const remedies = offer.dynamic.upstream.flatMap((provider) => {
    const remedy = dynamicProviderRemedy(offer.id, provider);
    return remedy ? [`<li>${esc(provider.label)}. ${esc(remedy)}</li>`] : [];
  });
  return remedies.length ? `<details><summary>Provider availability</summary><ul>${remedies.join("")}</ul></details>` : "";
}

function validManualId(id) {
  const provider = dynamicModelProviderId(id);
  return provider && id.length > provider.length + 1 && !/[\s\p{Cc}]/u.test(id) && new TextEncoder().encode(id).length <= 512;
}

function matches(option, terms) {
  const group = option.parentElement;
  const text = `${group.label} ${group.dataset.provider} ${option.text} ${option.value}`.toLowerCase();
  return terms.every((word) => text.includes(word));
}

function recentOptions(options, recent, terms) {
  return recent.map((id) => options.get(id)).filter((option) => option && !option.disabled && matches(option, terms));
}

function appendRecent(select, recent) {
  if (!recent.length) return;
  const group = select.ownerDocument.createElement("optgroup");
  group.label = "Recent on this device";
  group.append(...recent.map((option) => {
    const row = option.cloneNode(true);
    row.textContent = `${option.text} · ${option.parentElement.dataset.provider}`;
    return row;
  }));
  select.append(group);
}

function appendMatches(select, groups, terms, omit) {
  for (const group of groups) {
    const matchesHere = [...group.children].filter((option) => !omit.has(option.value) && matches(option, terms));
    if (!matchesHere.length) continue;
    const copy = group.cloneNode(false);
    copy.append(...matchesHere.map((option) => option.cloneNode(true)));
    select.append(copy);
  }
}

function keepSelected(select, id, options) {
  if (id && ![...select.options].some((option) => option.value === id)) {
    const option = options.get(id)?.cloneNode(true) || select.ownerDocument.createElement("option");
    option.value = id;
    if (!option.text) option.textContent = id;
    select.firstElementChild.after(option);
  }
  select.value = id;
}

function remember(picker, scope, id) {
  if (!id || !scope?.active()) return;
  void mergeCachedRecordsTogether([recentAddress(picker)], ([held]) => scope.active() ? [
    [id, ...(held?.value || []).filter((value) => value !== id)].slice(0, RECENT_LIMIT),
  ] : null).catch(() => {});
}

async function refresh(picker, button) {
  button.disabled = true;
  const message = picker.querySelector("[data-model-match]");
  message.textContent = "Refreshing models…";
  try {
    if (!await retryModelCatalog(picker.dataset.device)) throw new Error("device unavailable");
    message.textContent = "";
  } catch {
    message.textContent = "Could not refresh models. Check the device and try again.";
  } finally {
    button.disabled = false;
  }
}

function mount(picker) {
  const search = picker.querySelector("input");
  const select = picker.querySelector("select");
  const exact = picker.querySelector("[data-exact-model]");
  const status = picker.querySelector("[data-model-match]");
  const issue = picker.querySelector("[data-model-issue]");
  const manual = select.querySelector("[data-manual]");
  const defaultOption = select.options[0];
  const groups = [...select.querySelectorAll("optgroup")];
  const options = new Map(groups.flatMap((group) => [...group.children].map((option) => [option.value, option])));
  const remedies = new Map(groups.map((group) => [group.dataset.provider, group.dataset.remedy]));
  const scope = scopeFor(picker.dataset.device);
  let recent = [];

  function filter() {
    const chosen = select.value;
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const recentRows = recentOptions(options, recent, terms);
    select.replaceChildren(defaultOption.cloneNode(true));
    appendRecent(select, recentRows);
    appendMatches(select, groups, terms, new Set(recentRows.map((option) => option.value)));
    status.textContent = terms.length && select.options.length === 1 ? "No catalog matches." : "";
    keepSelected(select, chosen, manual?.value === chosen ? new Map([[chosen, manual]]) : options);
    exact.hidden = !validManualId(search.value) || options.has(search.value) || search.value === chosen;
  }

  search.oninput = filter;
  search.onkeydown = (event) => {
    if (event.isComposing || !["ArrowDown", "Enter"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "Enter" && !exact.hidden) exact.click();
    else select.focus();
  };
  select.addEventListener("change", () => {
    const id = select.value;
    const remedy = remedies.get(dynamicModelProviderId(id));
    issue.textContent = remedy || (id && !options.has(id) ? picker.dataset.missing : "");
    remember(picker, scope, id);
  });
  exact.onclick = () => {
    if (exact.hidden || !validManualId(search.value)) return;
    keepSelected(select, search.value, options);
    select.focus();
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const refreshButton = picker.querySelector("[data-model-refresh]");
  refreshButton.onclick = () => void refresh(picker, refreshButton);
  if (scope) {
    watchSettingsRecord(recentAddress(picker), (value) => {
      if (!scope.active() || !picker.isConnected || !Array.isArray(value)) return;
      recent = value;
      filter();
    }, { owner: picker });
  }
}

if (globalThis.customElements && !customElements.get(TAG)) {
  customElements.define(TAG, class extends HTMLElement {
    connectedCallback() {
      if (mounted.has(this) || !this.querySelector("select")) return;
      mounted.add(this);
      mount(this);
    }
  });
}
