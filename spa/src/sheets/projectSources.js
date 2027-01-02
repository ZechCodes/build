// The Sources section of Project settings: one card per folder a project cuts
// its workspaces from, each holding what that folder is — its label, where it
// stands, the branch new work starts from, and the remote its checkout pushes
// to — with its own Save and Remove.
//
// A project has no remote of its own (#228). Each source's is its checkout's
// `origin`, which the bridge reads back from the checkout for every row, so a
// card paints what the checkout holds, not what was typed into it once.

import { projectVisible } from "../core/spaceView.js";
import { esc } from "../core/text.js";
import { readCached } from "../core/localCache.js";
import { workspaceDisplayName } from "../core/workspaceModel.js";
import { fieldTraits } from "../core/fieldTraits.js";
import { attachRepoPicker, detachRepoPicker } from "./repoPicker.js";
import { mountSyncControls, syncControlsHtml } from "./sourceSyncControls.js";
import { sourceOwnershipState } from "../core/sourceOwnership.js";

/** The parts of a source a card shows, in the order it shows them. */
const FIELDS = ["name", "path", "base_branch", "remote"];

/** Which parts only a Git repository has. */
const GIT_FIELDS = new Set(["base_branch", "remote"]);

const LABELS = { name: "Label", path: "Folder", base_branch: "Base branch", remote: "Remote (origin)" };

const PLACEHOLDERS = { remote: "git@github.com:org/repo.git", base_branch: "main" };

/** What the card shows for a part of a source, as the bridge last said it. */
export const paintedValue = (source, field) =>
  field === "name" ? source.name || source.mount || "" : source[field] || "";

const fieldId = (field, index) => `ps-${field.replace("_", "")}-${index}`;

/** How the sheet edits a source on a bridge that serves
 *  `project.update_source`: every part of every source, bar the first
 *  source's folder, which is the project's home. */
const IN_PLACE = {
  editable: (field, index) => field !== "path" || index > 0,
  save: (callRpc, projectId, source, changes) =>
    callRpc("project.update_source", { project_id: projectId, source_id: source.id, ...changes }),
};

/** On an older bridge the one edit is the first source's remote, which is
 *  what `project.set_remote` writes. */
const FIRST_REMOTE_ONLY = {
  editable: (field, index) => field === "remote" && index === 0,
  save: (callRpc, projectId, _source, changes) =>
    callRpc("project.set_remote", { project_id: projectId, url: changes.remote }),
};

export function sourceEditing(project, editsSources, environmentSupport) {
  const ownership = sourceOwnershipState(project, environmentSupport);
  if (ownership === "unknown") return READ_ONLY;
  return ownership === "known" || editsSources ? IN_PLACE : FIRST_REMOTE_ONLY;
}

const READ_ONLY = { editable: () => false };

const shownFields = (source) => FIELDS.filter((field) => source.is_git !== false || !GIT_FIELDS.has(field));

function fieldHtml(source, index, field, editing) {
  const id = fieldId(field, index);
  const editable = editing.editable(field, index);
  const placeholder = PLACEHOLDERS[field] ? ` placeholder="${PLACEHOLDERS[field]}"` : "";
  const hint = field === "path" && index === 0
    ? '<div class="dim ps-hint">The first folder is the project\'s home and cannot move.</div>'
    : "";
  return `<div class="field" data-patch-key="${field}"><label for="${id}">${LABELS[field]}</label>
      <input id="${id}" data-patch-key="${field}" data-field="${field}" style="width:100%" ${fieldTraits("identifier")}${placeholder}
        value="${esc(paintedValue(source, field))}"${editable ? "" : " readonly"}>${hint}</div>`;
}

const sourceErrorHtml = notice => `<div class="adderr" data-source-error role="alert">${esc(notice?.error || "")}</div>`;

function cardHtml(source, index, { editing, removable, notice, sync, note = "" }) {
  const kind = source.is_git === false ? "Folder" : "Git repository";
  const editable = shownFields(source).some((field) => editing.editable(field, index));
  return `<article class="ps-source" data-patch-key="${esc(source.id)}" data-source-id="${esc(source.id)}" data-source-index="${index}">
    <header class="ps-source-head"><span class="ps-source-title">${esc(paintedValue(source, "name") || `Folder ${index + 1}`)}</span>
      <span class="ps-source-tag">${kind}</span></header>
    ${shownFields(source).map((field) => fieldHtml(source, index, field, editing)).join("")}
    ${syncControlsHtml(source, index, sync)}
    ${sourceErrorHtml(notice)}
    <div class="dim" data-source-status role="status">${esc(notice?.status || "")}</div>
    <div class="ps-source-warning" data-source-warning role="alert">${esc(notice?.warning || "")}</div>
    <footer class="row ps-source-foot">${[
      removable ? `<button class="btn danger mini" type="button" data-patch-key="remove" data-remove-source="${esc(source.id)}">Remove</button>` : "",
      editable ? `<button class="btn primary mini" type="button" data-patch-key="save" data-save-source="${esc(source.id)}" disabled>Save</button>` : "",
    ].join("")}</footer>${note}</article>`;
}

export function sourceCardsHtml(project, editing, { notices = {}, sync = {}, note = () => "" } = {}) {
  return (project.sources || []).map((source, index) => cardHtml(source, index, {
    editing, removable: index > 0 && project.sources.length > 1, notice: notices[source.id], sync, note: note(source),
  })).join("");
}

/** The section: a card per source, then the two ways one is added. */
export function sourcesSectionHtml(project, { editing, editsSources, environmentSupport, environmentName, editEnvironment = false, notices = {}, sync = {}, inPage = false, writesLocked = false }) {
  const ownership = sourceOwnershipState(project, environmentSupport);
  const heading = inPage ? "" : '<h4 id="ps-sources-h">Sources</h4>';
  const disabled = writesLocked ? " disabled" : "";
  return `<section class="ps-section" aria-labelledby="${inPage ? "project-settings-heading" : "ps-sources-h"}">${heading}
    <p class="sub">New workspaces are cut from these folders. A workspace that already exists keeps its own directories.</p>
    ${sourceHelpHtml(ownership, editsSources)}
    ${sourceGroupsHtml(project, { editing, ownership, environmentName, editEnvironment, notices, sync, writesLocked, inPage })}
    <div class="row"><button class="btn" id="psaddfolder" type="button"${disabled}>Add folder…</button>
      <button class="btn" id="psaddremote" type="button"${disabled}>Add Git remote…</button></div>
    <div id="psaddsource"></div>
    <div class="adderr" id="pssrcerr" role="alert"></div></section>`;
}

function sourceHelpHtml(ownership, editsSources) {
  if (ownership === "unknown") return `<p class="dim" data-source-ownership="unknown" role="status">Folder ownership is unavailable. Folders are read-only until this project's source information refreshes.</p>
    <button class="btn" id="psrefreshsources" type="button">Refresh folders</button>`;
  return ownership === "legacy" && !editsSources
    ? '<p class="dim">Update Build on this device to edit a folder\'s label, path and base branch here.</p>' : "";
}

function sourceGroupsHtml(project, { editing, ownership, environmentName, editEnvironment, notices, sync, writesLocked, inPage }) {
  const heading = inPage ? "h2" : "h5";
  const note = inPage ? '<div class="ps-source-warning" data-source-conflict role="status" hidden></div>' : "";
  const sources = project.sources || [];
  const addedIds = new Set((Array.isArray(project.added_sources) ? project.added_sources : []).map(source => source.id));
  const cards = sources.map((source, index) => {
    const inherited = ownership === "known" && !addedIds.has(source.id);
    const readOnly = writesLocked || ownership === "unknown" || inherited;
    return { inherited, html: cardHtml(source, index, {
      editing: readOnly ? READ_ONLY : editing,
      removable: !readOnly && sources.length > 1,
      notice: notices[source.id], sync: readOnly ? {} : sync, note,
    }) };
  });
  if (ownership === "legacy") return cards.map(card => card.html).join("");
  if (ownership === "unknown") return `<div data-source-group="unknown" data-patch-key="unknown">${cards.map(card => card.html).join("")}</div>`;
  const inherited = cards.filter(card => card.inherited).map(card => card.html).join("");
  const added = cards.filter(card => !card.inherited).map(card => card.html).join("");
  return `<div data-source-group="environment" data-patch-key="environment">${environmentSourceHeading(project, environmentName, editEnvironment, heading)}${inherited}</div>
    <div data-source-group="added" data-patch-key="added"><${heading}>Added to this project</${heading}>${added}</div>`;
}

function environmentSourceHeading(project, name, editable, heading) {
  const label = name || project.environment_name || project.environment_id || "environment";
  return `<${heading}>From ${esc(label)}</${heading}>${editable ? `<button class="btn mini" data-edit-environment>Edit in ${esc(label)}</button>` : ""}`;
}

const cardOf = (sheet, sourceId) =>
  [...sheet.querySelectorAll(".ps-source")].find((card) => card.dataset.sourceId === sourceId);

/** A write can settle after its card was repainted. Keep its refusal with the
 * opening's notices and show it on the current card, never a detached node. */
export function showSourceWriteError(sheet, notices, previous, sentence) {
  const sourceId = previous?.closest(".ps-source")?.dataset.sourceId;
  if (sourceId) notices[sourceId] = { ...notices[sourceId], error: sentence };
  const target = sourceId ? cardOf(sheet, sourceId)?.querySelector("[data-source-error]") : sheet.querySelector("#pssrcerr");
  if (target) target.textContent = sentence;
  return Boolean(target);
}

const sourceOf = (project, card) => (project.sources || [])[Number(card.dataset.sourceIndex)];

/** The parts of one card that differ from what the bridge last said. */
function cardChanges(card, source) {
  const changes = {};
  card.querySelectorAll("input[data-field]:not([readonly])").forEach((input) => {
    const value = input.value.trim();
    if (value !== paintedValue(source, input.dataset.field)) changes[input.dataset.field] = value;
  });
  return changes;
}

/** Every card's unsaved edits, by source id. Cards with none are left out. */
export function readSourceEdits(sheet, project) {
  const edits = {};
  sheet.querySelectorAll(".ps-source").forEach((card) => {
    const source = sourceOf(project, card);
    const changes = source ? cardChanges(card, source) : {};
    if (Object.keys(changes).length) edits[card.dataset.sourceId] = changes;
  });
  return edits;
}

function markDirty(card, source, pending, writesLocked) {
  const save = card.querySelector("[data-save-source]");
  if (!save) return;
  const disabled = Boolean(writesLocked || pending?.has(save)) || !Object.keys(cardChanges(card, source)).length;
  if (save.disabled !== disabled) save.disabled = disabled;
}

/** Put unsaved edits back into the cards they were typed into. */
export function restoreSourceEdits(sheet, project, edits = {}, pending, writesLocked) {
  Object.entries(edits).forEach(([sourceId, changes]) => {
    const card = cardOf(sheet, sourceId);
    if (!card) return;
    Object.entries(changes).filter(([field]) => FIELDS.includes(field)).forEach(([field, value]) => {
      const input = card.querySelector(`input[data-field="${field}"]:not([readonly])`);
      if (input && input.value.trim() !== value) input.value = value;
    });
    markDirty(card, sourceOf(project, card), pending, writesLocked);
  });
}

/** What a save says once it lands: how many existing workspace checkouts
 *  followed the remote, when any did, and — apart, as a warning — which
 *  workspaces Git could not move and so still use the old one. A workspace
 *  in another space gets no name or path. */
export function savedNotice(changed, workspaces = [], deviceId) {
  const moved = Number(changed?.checkouts_updated) || 0;
  const status = moved
    ? `Saved. ${moved} existing workspace checkout${moved === 1 ? "" : "s"} now use${moved === 1 ? "s" : ""} the new remote.`
    : "Saved.";
  return { status, warning: leftBehindWarning(changed?.checkouts_failed, workspaces, deviceId) };
}

function leftBehindWarning(failed, workspaces, deviceId) {
  if (!Array.isArray(failed) || !failed.length) return "";
  const nameOf = (left) => {
    const workspace = workspaces.find((candidate) => (candidate?.workspace_id || candidate?.id) === left.workspace_id);
    if (!projectVisible(deviceId, workspace?.project_id)) return "a workspace";
    return workspace ? workspaceDisplayName(workspace, left.path) : left.path;
  };
  const count = failed.length === 1 ? "1 existing workspace still uses" : `${failed.length} existing workspaces still use`;
  return `${count} the old remote because Git could not change it there: ${failed.map(nameOf).join(", ")}.`;
}

async function cachedWorkspaces(deviceId) {
  const record = await readCached({ deviceId, entityId: "", kind: "workspaces" });
  return Array.isArray(record?.value) ? record.value : [];
}

/**
 * Wire every card: typing marks it dirty and keeps the draft, Save sends only
 * what changed through `editing.save`, Remove takes the source off. Each
 * write answers the project row, which `write(send, button, errorElement,
 * onDone)` puts in the cache; the sheet repaints from there once `onDone`
 * has settled.
 */
export function mountSourceCards(sheet, project, { editing, callRpc, deviceId, write, syncInFlight, syncing, pending, writesLocked, saveDraft, onSaved, onSyncAccepted, onSyncSettled }) {
  sheet.querySelectorAll(".ps-source").forEach((card) => {
    const source = sourceOf(project, card);
    if (!source) return;
    mountSyncControls(card, source, { callRpc, projectId: project.project_id, write, syncInFlight, syncing, pending, writesLocked, onSyncAccepted, onSyncSettled });
    card.querySelectorAll("input[data-field]:not([readonly])").forEach((input) => {
      input.oninput = () => { markDirty(card, source, pending, writesLocked); saveDraft(true); };
    });
    const remote = card.querySelector('input[data-field="remote"]');
    if (remote?.readOnly) detachRepoPicker(remote);
    else if (remote) attachRepoPicker(remote, deviceId);
    const save = card.querySelector("[data-save-source]");
    markDirty(card, source, pending, writesLocked);
    if (save) save.onclick = () => void saveCard(card, source, { editing, callRpc, deviceId, project, write, onSaved });
  });
  sheet.querySelectorAll("[data-remove-source]").forEach((button) => {
    button.onclick = () => void write(
      () => callRpc("project.remove_source", { project_id: project.project_id, source_id: button.dataset.removeSource }),
      button,
      sheet.querySelector("#pssrcerr"),
    );
  });
}

function settleSavedFields(card, accepted, submitted) {
  const saved = (accepted?.sources || []).find(source => source.id === card.dataset.sourceId);
  if (!saved) return;
  for (const [input, value] of submitted) {
    const acceptedValue = paintedValue(saved, input.dataset.field);
    if (input.value === value && value !== acceptedValue) input.value = acceptedValue;
  }
}

async function saveCard(card, source, { editing, callRpc, deviceId, project, write, onSaved }) {
  const changes = cardChanges(card, source);
  const submitted = [...card.querySelectorAll("input[data-field]")]
    .filter(input => Object.hasOwn(changes, input.dataset.field)).map(input => [input, input.value]);
  const error = card.querySelector("[data-source-error]");
  await write(
    () => editing.save(callRpc, project.project_id, source, changes),
    card.querySelector("[data-save-source]"),
    error,
    async (changed) => {
      settleSavedFields(card, changed, submitted);
      onSaved(source.id, savedNotice(changed, await cachedWorkspaces(deviceId), deviceId));
    },
  );
}
