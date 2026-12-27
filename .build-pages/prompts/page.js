const $ = id => document.getElementById(id);
const agents = new Map();
const documents = new Map();
const selections = new Map();
const creating = new Set();
const idPattern = /^[a-z0-9][a-z0-9_-]*$/i;
const profilesPath = agent => `${ROOT}/${agent}/profiles`;
const profilePath = (agent, profile) => `${profilesPath(agent)}/${profile}.json`;
const activePath = agent => `${ROOT}/${agent}/active.json`;
const statusPath = agent => `${ROOT}/${agent}/status.json`;
const currentAgent = () => agents.get($("agent").value);
const currentDoc = () => currentAgent()?.docs.get($("profile").value);
const standardDoc = () => currentAgent()?.docs.get(STANDARD);
let renderedDoc;
let renderedShape;
let drawnFields = [];
let dialogAction;
let scanning;

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function text(id, content) {
  const target = $(id);
  if (target.textContent !== content) target.textContent = content;
}

function message(id, content) {
  text(id, content);
  $(id).hidden = !content;
}

function options(select, entries, value) {
  const signature = JSON.stringify(entries);
  if (select.dataset.options !== signature) {
    select.replaceChildren(...entries.map(([id, name]) => new Option(name, id)));
    select.dataset.options = signature;
  }
  if (select.value !== value) select.value = value;
  select.disabled = entries.length === 0;
}

function canRefresh(doc) {
  if (dialogAction?.doc === doc) return false;
  return currentDoc() !== doc || !$("fields").contains(document.activeElement);
}

function modelChanged() {
  const agent = currentAgent();
  if (agent) syncProfiles(agent);
  paint();
}

function getDocument(agent, id) {
  const path = profilePath(agent.id, id);
  if (documents.has(path)) return documents.get(path);
  const doc = new ProfileFile(path, modelChanged, canRefresh);
  doc.id = id;
  documents.set(path, doc);
  return doc;
}

async function readConfig(path) {
  try {
    return { value: formatOne((await files.read(path)).text) };
  } catch (error) {
    return { error };
  }
}

async function refreshActive(agent) {
  if (agent.activeJob || agent.mutating) return agent.activeJob;
  agent.activeJob = readConfig(activePath(agent.id));
  const { value, error } = await agent.activeJob;
  agent.activeJob = null;
  agent.active = value;
  agent.activeError = error?.message ?? (idPattern.test(value?.profile ?? "") ? "" : "Choose a valid profile.");
  modelChanged();
}

async function refreshStatus(agent) {
  if (agent.statusJob) {
    agent.statusAgain = true;
    return;
  }
  agent.statusJob = true;
  do {
    agent.statusAgain = false;
    const { value, error } = await readConfig(statusPath(agent.id));
    agent.status = value;
    agent.statusError = error && !missing(error) ? error.message : "";
  } while (agent.statusAgain);
  agent.statusJob = false;
  modelChanged();
}

async function loadAgent(id) {
  if (agents.has(id)) return agents.get(id);
  const { value, error } = await readConfig(`${ROOT}/${id}/agent.json`);
  if (error && missing(error)) return null;
  const agent = { id, label: value?.name || id, error: error?.message, docs: new Map() };
  agents.set(id, agent);
  files.onChange(activePath(id), () => void refreshActive(agent));
  files.onChange(statusPath(id), () => void refreshStatus(agent));
  void refreshActive(agent);
  void refreshStatus(agent);
  return agent;
}

async function scanProfiles(agent) {
  try {
    const entries = await files.list(profilesPath(agent.id));
    const ids = new Set(entries.filter(entry => entry.kind === "file" && entry.name.endsWith(".json"))
      .map(entry => entry.name.slice(0, -5)).filter(id => idPattern.test(id)));
    for (const id of ids) {
      if (creating.has(profilePath(agent.id, id))) continue;
      const doc = getDocument(agent, id);
      agent.docs.set(id, doc);
      await doc.refresh();
    }
    for (const [id, doc] of agent.docs) {
      if (ids.has(id) || doc.edited || doc.saving) continue;
      if (!canRefresh(doc)) continue;
      doc.stop();
      documents.delete(doc.path);
      agent.docs.delete(id);
    }
    agent.profileError = "";
  } catch (error) {
    agent.profileError = error.message;
  }
}

async function scan() {
  try {
    const entries = await files.list(ROOT);
    const ids = entries.filter(entry => entry.kind === "directory" && idPattern.test(entry.name));
    const found = await Promise.all(ids.map(({ name }) => loadAgent(name)));
    await Promise.all(found.filter(Boolean).map(scanProfiles));
    message("catalog-error", found.some(Boolean) ? "" : "No agent profiles found.");
  } catch (error) {
    message("catalog-error", `Couldn’t list agent profiles. ${error.message}`);
  }
  const entries = Array.from(agents.values(), agent => [agent.id, agent.label]);
  options($("agent"), entries, $("agent").value || entries[0]?.[0] || "");
  modelChanged();
}

function discover() {
  scanning ??= scan().finally(() => { scanning = null; });
  return scanning;
}

function listedProfiles(agent) {
  return Array.from(agent.docs.values()).filter(doc => doc.state.value?.deleted !== true || doc.edited)
    .sort((left, right) => Number(right.id === STANDARD) - Number(left.id === STANDARD) ||
      (left.value?.name || left.id).localeCompare(right.value?.name || right.id));
}

function syncProfiles(agent) {
  const entries = listedProfiles(agent).map(doc => {
    const broken = doc.state.error ? " · File error" : "";
    const inUse = agent.status?.in_use || agent.active?.profile;
    const active = doc.id === inUse ? " · In use"
      : doc.id === agent.active?.profile ? " · Selected for voice" : "";
    return [doc.id, (doc.value?.name || doc.id) + active + broken];
  });
  const preferred = selections.get(agent.id) || agent.active?.profile || STANDARD;
  const value = entries.some(([id]) => id === preferred) ? preferred : entries[0]?.[0] || "";
  options($("profile"), entries, value);
}

function dateLabel(value) {
  const at = new Date(value);
  return Number.isFinite(+at) && value ? new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "short",
  }).format(at) : "";
}

function loadedName(agent, id) {
  return agent.docs.get(id)?.state.value?.name || id;
}

function voiceMessage(agent) {
  if (!agent) return "";
  if (agent.statusError) return `Couldn’t read the voice status. ${agent.statusError}`;
  if (!agent.status) return "Voice hasn’t loaded a profile yet.";
  const { in_use: inUse, at, error } = agent.status;
  const name = loadedName(agent, inUse);
  if (error) {
    const fallback = name ? ` Voice is using ${name}.` : "";
    return `Voice couldn’t load the selected profile. ${error}${fallback}`;
  }
  if (!name) return "Voice hasn’t loaded a profile yet.";
  const time = dateLabel(at);
  return `Voice last loaded ${name}${time ? ` on ${time}` : ""}.`;
}

function nextConversation(agent) {
  if (!agent || !agent.status || !agent.active) return false;
  const { in_use: inUse, loaded, error } = agent.status;
  const active = agent.active.profile;
  if (error || !active) return false;
  if (active !== inUse) return true;
  if (active === STANDARD) return false;
  const saved = agent.docs.get(active)?.state.revision;
  return Boolean(saved && saved !== loaded);
}

function validProfile(doc) {
  return Boolean(doc?.state.value && !doc.state.value.deleted);
}

function canChooseProfile(agent, doc) {
  return !doc.edited && !doc.saving && !doc.conflict && !agent.mutating && !agent.activeError
    && agent.active?.profile !== doc.id;
}

function usedByVoice(agent, doc) {
  return doc.id === agent.status?.in_use;
}

function paintControls(agent, doc) {
  const valid = validProfile(doc);
  const mutable = valid && doc.id !== STANDARD;
  const canChoose = valid && canChooseProfile(agent, doc);
  $("use").disabled = !canChoose;
  $("clone").disabled = !valid || Boolean(doc.conflict);
  $("clone-standard").disabled = $("clone").disabled;
  $("rename").hidden = $("delete").hidden = !mutable;
  $("rename").disabled = !mutable || Boolean(doc.conflict);
  $("delete").disabled = !mutable || !canChoose || usedByVoice(agent, doc);
}

function saveMessage(doc) {
  if (doc.conflict) return "Save paused";
  if (doc.writeError) return `Couldn’t save. ${doc.writeError.message}`;
  if (doc.saving || doc.edited) return "Saving";
  if (doc.state.error) return "File error";
  if (!doc.state.value) return "Loading…";
  return doc.id === STANDARD ? "Read-only" : "Saved";
}

function showOtherDrafts(doc) {
  const others = [...documents.values()].filter(file => file !== doc && file.edited);
  const needsAction = others.filter(file => file.conflict || file.writeError);
  const names = list => list.map(file => file.value?.name || file.id).join(", ");
  const problem = needsAction.length ? `Return to ${names(needsAction)} to finish saving.` : "";
  const saving = others.filter(file => !needsAction.includes(file));
  message("other-drafts", [problem, saving.length ? `Saving ${names(saving)}…` : ""].filter(Boolean).join(" "));
}

function paint() {
  const agent = currentAgent();
  const doc = currentDoc();
  const focused = $("fields").contains(document.activeElement) ? document.activeElement : null;
  const top = focused?.getBoundingClientRect().top;
  paintControls(agent, doc);
  message("voice-status", voiceMessage(agent));
  $("next").hidden = !nextConversation(agent);
  $("workspace").hidden = !agent;
  showOtherDrafts(doc);
  if (agent) paintProfile(agent, doc);
  if (focused?.isConnected) window.scrollBy(0, focused.getBoundingClientRect().top - top);
}

function profileProblems(agent, doc) {
  const agentError = agent.error || agent.profileError || agent.activeError;
  const fileError = doc?.state.error ? `Couldn’t read ${doc.id}.json. ${doc.state.error.message}` : "";
  const empty = doc ? "" : "No profiles found for this agent.";
  return [agentError, fileError, empty].filter(Boolean).join(" ");
}

function paintProfile(agent, doc) {
  message("profile-error", profileProblems(agent, doc));
  text("profile-name", doc?.value?.name || doc?.id || "Profiles");
  paintSaveStatus(doc);
  if (doc) paintConflict(doc);
  else $("conflict").hidden = true;
  paintFields(doc);
  paintComparison(doc);
}

function paintSaveStatus(doc) {
  text("save-status", doc ? saveMessage(doc) : "");
  $("save-row").dataset.state = doc?.writeError || doc?.conflict ? "error" : "";
  $("retry").hidden = !doc?.writeError;
  $("standard").hidden = !validProfile(doc) || doc.id !== STANDARD;
}

function choose(agent, id) {
  selections.set(agent.id, id);
  syncProfiles(agent);
  paint();
}

function refreshPrevious(previous) {
  if (previous && previous !== currentDoc()) {
    void previous.save();
    void previous.refresh();
  }
}

$("agent").addEventListener("change", () => {
  const previous = renderedDoc;
  modelChanged();
  refreshPrevious(previous);
  void discover();
});
$("profile").addEventListener("change", () => {
  const previous = renderedDoc;
  choose(currentAgent(), $("profile").value);
  refreshPrevious(previous);
});
$("fields").addEventListener("focusout", () => {
  queueMicrotask(() => {
    const doc = currentDoc();
    if (doc) void doc.refresh();
    paint();
  });
});
$("retry").addEventListener("click", () => void currentDoc()?.save());
$("keep").addEventListener("click", () => void currentDoc()?.resolve(true));
$("reload").addEventListener("click", () => void currentDoc()?.resolve(false));

function slug(name) {
  return name.normalize("NFKD").replace(/\p{Mark}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "profile";
}

async function unusedProfile(agent, name) {
  const base = slug(name);
  const entries = await files.list(profilesPath(agent.id));
  const taken = new Set(entries.map(entry => entry.name));
  let id = base;
  for (let number = 2; taken.has(id + ".json"); number += 1) id = `${base}-${number}`;
  return id;
}

async function cloneProfile(agent, doc, name) {
  const id = await unusedProfile(agent, name);
  const path = profilePath(agent.id, id);
  creating.add(path);
  try {
    try {
      await files.read(path);
      throw new Error("A profile with this file name just appeared. Try again.");
    } catch (error) {
      if (!missing(error)) throw error;
    }
    const value = { ...structuredClone(doc.value), name };
    const saved = await files.writeJson(path, value);
    const clone = getDocument(agent, id);
    clone.state = { ...saved, value };
    clone.needsRead = false;
    agent.docs.set(id, clone);
    choose(agent, id);
  } finally {
    creating.delete(path);
  }
}

async function withActive(agent, action) {
  if (agent.mutating) return;
  agent.mutating = true;
  paint();
  try {
    await agent.activeJob;
    const active = formatOne((await files.read(activePath(agent.id))).text);
    await action(active);
  } finally {
    agent.mutating = false;
    await refreshActive(agent);
  }
}

async function useProfile(agent, doc) {
  await withActive(agent, async active => {
    const previous = doc.state.revision;
    doc.needsRead = true;
    await doc.refresh();
    if (doc.state.error || doc.state.value?.deleted) throw new Error("This profile is unavailable.");
    if (doc.edited || doc.conflict || previous !== doc.state.revision) {
      throw new Error("The profile changed. Check it before using it.");
    }
    await files.writeJson(activePath(agent.id), { ...active, profile: doc.id });
  });
}

async function deleteProfile(agent, doc) {
  await withActive(agent, async active => {
    const status = await readConfig(statusPath(agent.id));
    if (active.profile === doc.id || status.value?.in_use === doc.id) {
      throw new Error("This profile is in use. Choose another profile and start a conversation before deleting it.");
    }
    await doc.remove();
    choose(agent, active.profile);
  });
}

const dialog = $("action-dialog");
const actionLabels = { clone: "Clone", rename: "Rename", delete: "Delete" };

function openAction(kind) {
  const agent = currentAgent();
  const doc = currentDoc();
  dialogAction = { kind, doc, agent };
  text("action-title", `${actionLabels[kind]} profile`);
  text("action-detail", kind === "delete" ? `Delete “${doc.value.name}”?` : "");
  text("confirm", actionLabels[kind]);
  $("name-field").hidden = kind === "delete";
  $("name").value = kind === "rename" ? doc.value.name : "";
  $("name").required = kind !== "delete";
  message("action-error", "");
  dialog.showModal();
  $(kind === "delete" ? "cancel" : "name").focus();
}

for (const kind of Object.keys(actionLabels)) $(kind).addEventListener("click", () => openAction(kind));
$("clone-standard").addEventListener("click", () => openAction("clone"));
$("cancel").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => {
  const previous = dialogAction?.doc;
  dialogAction = null;
  if (previous) void previous.refresh();
});
dialog.addEventListener("cancel", event => { if ($("confirm").disabled) event.preventDefault(); });

function action(kind, agent, doc, name) {
  if (kind === "clone") return cloneProfile(agent, doc, name);
  if (kind === "rename") return doc.edit(nameKey, name, { now: true });
  return deleteProfile(agent, doc);
}

async function confirmAction() {
  if ($("confirm").disabled) return;
  const { kind, doc, agent } = dialogAction;
  const name = $("name").value.trim();
  if (kind !== "delete" && !name) return message("action-error", "Enter a profile name.");
  $("confirm").disabled = $("cancel").disabled = true;
  try {
    await action(kind, agent, doc, name);
    dialog.close();
    if (kind !== "rename") $("profile").focus({ preventScroll: true });
  } catch (error) {
    message("action-error", error.message);
  } finally {
    $("confirm").disabled = $("cancel").disabled = false;
  }
}
$("confirm").addEventListener("click", () => void confirmAction());
$("name").addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.isComposing) void confirmAction();
});

$("use").addEventListener("click", async () => {
  try {
    await useProfile(currentAgent(), currentDoc());
  } catch (error) {
    message("catalog-error", `Couldn’t choose that profile. ${error.message}`);
  }
});

void discover();
function refreshVisiblePage() {
  if (document.hidden) return;
  // Voice writes an ignored file, so Git change hints may omit it.
  const agent = currentAgent();
  if (agent) void refreshStatus(agent);
  void discover();
}
setInterval(refreshVisiblePage, 5000);
document.addEventListener("visibilitychange", refreshVisiblePage);
