// Filing a task without leaving the list.
//
// #57: "Task creation should be inline and support file attachments."
// It was a modal over a dialog over the tab: you left the list to file against
// it, and you could not attach the screenshot that was the reason you were
// filing at all. So the form opens IN the tab, at the head of the list it is
// about, and it takes files the way the chat composer takes them.
//
// ## Mounted once, like everything else on this bar
//
// The composer is made when it opens and is the same DOM until it closes. That
// is not a style rule — it is the only way it can work. A title half typed, a
// caret in the body, three files going up in the tray and a menu the reader
// has open are all state that lives in the DOM, and the Tasks tab repaints
// whenever a push says a task moved. So nothing here re-renders on a paint:
// the title, the body, the tray and the three menus are written once, and the
// only zone that is ever redrawn is the assignee's, because choosing a kind
// that cuts a workspace grows two more fields.
//
// ## What it reuses rather than reimplements
//
// `mountComposerAttachments` (core/composer.js) — the paperclip, the paste, the
// drop, the tray, the per-chip failure. It asks only for a handful of ids and
// an `upload`, so this renders the shape it needs and hands it a project-scoped
// upload instead of a conversation-scoped one.
//
// `mountFilterMenu` (core/filterMenuControl.js) — column, priority and labels,
// so the form reads as the bar above it. Labels are the one that also INVENTS:
// a filter chooses from what is, and a composer has to be able to name a label
// nobody has used yet.
//
// `mountVoiceMessage` (core/voiceMessage.js) — the microphone, where the
// machine the task is filed on turns recordings into text. A task being filed
// has nobody to listen, so the text joins the description and the recording is
// given up; it is never one of the task's files. Leaving the form stops the
// microphone and keeps the recording with the draft, and Cancel throws both
// away.
//
// The assignee keeps its own control (core/trackerAssigneeControl.js) and is
// deliberately not a filter menu: two of its five kinds open forms, and one of
// them cuts a checkout. Filing a task and starting an agent on a new
// workspace in one press is the thing this tracker has that GitHub's does not,
// and a pick-one-of-a-list cannot say it.

import { App } from "../appState.js";
import { esc, messageOf } from "./text.js";
import {
  composerPartIds, composerPreviewsHtml, autoGrow, mountComposerAttachments, voiceControlHtml, voicePanelHtml,
} from "./composer.js";
import { mountFilterMenu } from "./filterMenuControl.js";
import { uiAddress, updateUiState, watchUiState } from "./localUiState.js";
import { confirmAction } from "./confirm.js";
import { PRIORITIES, columnsOf } from "./trackerModel.js";
import { assignRefusalText } from "./trackerAssignee.js";
import {
  assigneeControlHtml,
  assigneeDraftReshapes,
  draftAssignee,
  draftStartsWork,
  draftWaitsOnAWorkspace,
  emptyAssigneeDraft,
  refusesWorkerName,
  wireAssigneeControl,
} from "./trackerAssigneeControl.js";
import { STARTING_LEVEL } from "./attentionLevel.js";
import { levelFieldHtml, levelParam, mountLevelField, startingLevelOr } from "./levelField.js";
import { fieldTraits } from "./fieldTraits.js";
import { uploadedTaskFiles } from "./taskAttachments.js";
import { uploadTaskFile } from "./attachmentUpload.js";
import { contextFor, deviceContextIdentity } from "./deviceContexts.js";
import { mountTaskSecretForm } from "./taskSecretForm.js";
import { taskSecretFormStatusHtml } from "./taskSecretRender.js";
import { mountVoiceMessage } from "./voiceMessage.js";

// A file can still be uploading when the reader switches spaces. Keep the
// live entries in this tab, alongside the recording, outside the text store.
const filingTrays = new Map();

function takeFilingTray(key) {
  const files = filingTrays.get(key) || [];
  filingTrays.delete(key);
  return files;
}

const PREFIX = "task-new";
const INPUT_ID = `${PREFIX}-body`;
const filingDraftAddress = ({ deviceId, projectId, starting }) =>
  uiAddress({ deviceId, entityId: projectId, view: "task-composer", kind: "draft", sub: starting?.sub || "" });
const emptyFilingDraft = () => ({ title: "", body: "", status: [], priority: [], labels: [], level: STARTING_LEVEL, assignee: emptyAssigneeDraft("none") });

export function clearAcceptedFilingDraft(scope, attempt, current) {
  return updateUiState(filingDraftAddress(scope), held =>
    JSON.stringify(held) === JSON.stringify(attempt.formDraft) ? emptyFilingDraft() : held, current);
}
const FAILED_ATTACHMENT_NOTE = "Remove the failed attachment before filing this task.";
const KEPT_RECORDING_NOTES = {
  failed: "Retry or delete the recording before filing this task.",
  ready: "Delete the recording before filing this task.",
};
const VOICE_WORDS = {
  dictate: "Dictate the description", ready: "Recording stopped.", added: "The text was added to the description.",
};
/** What the File press says while a recording's text is still to come. */
const VOICE_WAITS = { requesting: "recording…", recording: "recording…", transcribing: "transcribing…" };

/**
 * What a priority menu offers.
 *
 * Not `none`: an unset menu already means none, and offering it as a row would
 * be two ways to say one thing — the menu's own Clear is the way back. What
 * that buys is a press that reads as the FIELD until it is answered ("Priority",
 * then "High"), which is how the column beside it reads too.
 */
export const priorityMenuOptions = () =>
  PRIORITIES.filter((priority) => priority.id !== "none").map((priority) => ({
    value: priority.id,
    label: priority.label,
  }));

/** What a column menu offers. Every column, and no "any": a task is filed
 *  INTO one, and the verb's own default is the first. */
export const columnMenuOptions = (columns) =>
  columnsOf(columns).map((column) => ({ value: column.id, label: column.name }));

/** What a label menu offers: every label the project's tasks already wear,
 *  plus whatever this draft has invented, so a coined label stays on the list
 *  it was coined into. */
export const labelMenuOptions = (known, chosen) => {
  const named = new Set((known || []).map((label) => label.value ?? label));
  const rows = (known || []).map((label) => (label.value === undefined ? { value: label, label } : label));
  for (const one of chosen || []) {
    if (!named.has(one)) rows.push({ value: one, label: one });
  }
  return rows.filter((row) => row.value !== "");
};

/** A field, or nothing at all. Nothing is what the verb's own defaults are
 *  said with: `tasks.create` reads an absent `status` as Backlog and an
 *  absent `priority` as none, and an empty string is not absent. */
const said = (key, value) => (value ? { [key]: value } : null);

/** The one value a single-choice menu holds. */
const only = (chosen) => (chosen?.length ? chosen[0] : "");

/** The form as `tasks.create` params. A field nobody filled in is left off:
 *  the verb's own defaults are the record's defaults, and sending an empty
 *  string instead would store one. */
export function composedTaskParams(draft, { projectId, deviceId, assignee, attachments }) {
  return {
    project_id: projectId,
    title: String(draft.title || "").trim(),
    ...said("body", String(draft.body || "").trim() && draft.body),
    ...said("labels", draft.labels?.length && draft.labels),
    ...said("priority", only(draft.priority)),
    ...said("status", only(draft.status)),
    ...said("assignee", assignee),
    ...said("attachments", attachments?.length && attachments),
    ...levelParam(deviceId, draft.level),
  };
}

/**
 * Whether the files this form sent went nowhere.
 *
 * The same trap a dropped assignee falls into, and for the same reason: a v1
 * handler parses params into its own struct and serialises THAT back before
 * the implementation reads them, so a field the bridge predates is dropped at
 * the facade rather than refused (`api/v1/mod.rs`). Filing with attachments on
 * a bridge whose `tasks.create` does not take them therefore answers ok, with
 * a filed task carrying no files and nothing in the answer that says so.
 *
 * "I attached the screenshot and it is not there" is worth a sentence, because
 * the screenshot was usually the reason for filing.
 */
export const attachmentsWentNowhere = (sent, answer) =>
  Boolean(sent?.length) && !(answer?.task?.attachments?.length);

/** Whether closing now would throw anything away. A composer with no tray has
 *  nothing in one, which is why the tray is asked rather than assumed. */
export const composerHasContent = (draft, attachments) =>
  Boolean(
    String(draft.title || "").trim() ||
      String(draft.body || "").trim() ||
      draft.labels?.length ||
      (attachments && !attachments.isEmpty()),
  );

const ids = composerPartIds(INPUT_ID);
const savedDraftFields = (saved) => ({
  title: saved.title,
  body: saved.body || "",
  status: saved.status || [],
  priority: saved.priority || [],
  labels: saved.labels || [],
  level: startingLevelOr(saved.level),
});

/// The body box, in the shape `mountComposerAttachments` reads: it asks for
/// `.composer`, the tray, the textarea, the hidden file input and the
/// paperclip, and wires the paste and the drop onto the root it is handed. The
/// LAYOUT is ours — a send arrow belongs on a message, not on a form.
///
/// The paperclip and tray stand with the draft, including before the bridge
/// has greeted. A refused upload stays in the tray and says why.
const bodyBoxHtml = () => `${composerPreviewsHtml(INPUT_ID)}
  <div class="composer attachable task-compose-body">
    <textarea id="${INPUT_ID}" rows="3" ${fieldTraits("prose")} placeholder="Anything the title leaves out (markdown)"></textarea>
    ${voicePanelHtml(ids, "Dictation")}
    <div class="composer-bar">
      <span class="hint task-compose-hint"></span>
      <div class="composer-actions">
        <input type="file" id="${ids.file}" class="composer-file" multiple hidden>
        <div class="composer-attach" id="${ids.attach}"></div>
        ${voiceControlHtml(ids)}
      </div>
    </div>
    <div class="composer-dropmask" aria-hidden="true"><span>Drop to attach</span></div>
  </div>`;

const frameHtml = (projectName, deviceId) => `<section class="task-compose" aria-label="File a task in ${esc(projectName)}">
    <input class="task-compose-title" id="${PREFIX}-summary" type="text" ${fieldTraits("line", "next")}
      placeholder="What should be done" aria-label="Title">
    ${bodyBoxHtml()}
    <div class="task-compose-facets"></div>
    <div class="task-compose-assignee"></div>
    ${levelFieldHtml(deviceId)}
    <p class="warn task-compose-error" hidden></p>
    ${taskSecretFormStatusHtml}
    <p class="sub task-compose-waiting" role="status" hidden>Filing the task, cutting the checkout and starting the agent. This can take a minute on a large repository.</p>
    <div class="task-compose-row">
      <button class="btn" type="button" data-compose-cancel>Cancel</button>
      <button class="btn primary" type="button" data-compose-file>File task</button>
    </div>
  </section>`;

/** The three menus, in the order a reader fills them. */
const FACETS = [
  { name: "status", label: "Column", multi: false },
  { name: "priority", label: "Priority", multi: false },
  { name: "labels", label: "Labels", multi: true, summary: "count", invent: (word) => `Create “${word}”` },
];

function watchComposerCatalog(deviceId, paint) {
  const context = contextFor(deviceId);
  if (!context) return;
  // Subscribe before reading so a newer cache publication takes precedence.
  let heardCatalog = false;
  const stop = context.onModelCatalogChanged((offered) => {
    heardCatalog = true;
    paint(offered);
  });
  void context.modelCatalog().then((offered) => {
    if (!heardCatalog) paint(offered);
  }).catch(() => {});
  return stop;
}

/**
 * Open the composer into `host`.
 *
 * `onFiled(answer, outcome)` is handed the whole answer and what the answer did
 * not say for itself. `onClosed` runs however it ends, so the caller can put
 * the focus back where the reader left it.
 *
 * `starting` is `{ sub, title, body }`: a form that opens on words of its own.
 * `sub` names its draft, apart from the project's ordinary one, and the words
 * go in only where that draft holds none.
 */
const composerProjectName = (name, id) => name || id || "this project";

export function openTaskComposer(host, {
  projectId,
  deviceId = "",
  projectName,
  columns,
  labels = [],
  options,
  catalog = null,
  callRpc,
  onFiled = null,
  onClosed = null,
  secretForm = null,
  starting,
}) {
  host.innerHTML = frameHtml(composerProjectName(projectName, projectId), deviceId);
  const root = host.querySelector(".task-compose");
  const title = root.querySelector(`#${PREFIX}-summary`);
  const body = root.querySelector(`#${INPUT_ID}`);
  const fitBody = autoGrow(body);
  const facets = root.querySelector(".task-compose-facets");
  const assigneeHost = root.querySelector(".task-compose-assignee");
  const errorLine = root.querySelector(".task-compose-error");
  const waitingLine = root.querySelector(".task-compose-waiting");
  const filePress = root.querySelector("[data-compose-file]");
  const cancelPress = root.querySelector("[data-compose-cancel]");

  const draft = { title: "", body: "", status: [], priority: [], labels: [], level: STARTING_LEVEL };
  const state = { draft: emptyAssigneeDraft("none"), catalog, busy: false, closed: false };
  const draftAddress = filingDraftAddress({ deviceId, projectId, starting });
  const snapshot = () => ({ ...draft, assignee: state.draft });
  const draftRecord = watchUiState(draftAddress, (saved) => {
    if (state.closed || !saved || typeof saved.title !== "string") return;
    Object.assign(draft, savedDraftFields(saved));
    state.draft = saved.assignee || state.draft;
    paintWords();
    paintMenus();
    levelChoice.show(draft.level);
    paintAssignee();
    paintPress();
  }, { debounceMs: 180 });
  function paintWords() {
    if (title.value !== draft.title) title.value = draft.title;
    if (body.value !== draft.body) body.value = draft.body;
    fitBody();
  }
  const saveDraft = (debounced = false) => {
    if (debounced) draftRecord.schedule(snapshot());
    else void draftRecord.write(snapshot());
  };

  const levelChoice = mountLevelField(root, (level) => {
    draft.level = level;
    saveDraft();
  });

  // ---- the parts that are made once ----------------------------------------

  // `let`, and the paints below are declarations rather than consts: mounting
  // the tray calls `onChange` while it is still being mounted, so everything it
  // can reach has to exist before the mount rather than after it.
  let attachments = null;
  let voice = null;
  function makeSecrets() {
    return mountTaskSecretForm({ deviceId, projectId, target: "new_body", call: callRpc,
      eligible: () => !state.closed, onChange: syncSecrets,
      onAccepted: (_answer, attempt, current) => clearAcceptedFilingDraft({ deviceId, projectId, starting }, attempt, current) });
  }
  const secrets = secretForm || makeSecrets();
  const trayKey = JSON.stringify([App.accountEpoch, deviceContextIdentity(deviceId), draftAddress]);
  let lastChips = "", files = takeFilingTray(trayKey), restoredAttempt = null;

  function restoreFiles() {
    const attempt = secrets.refused();
    if (!attempt || attempt.localId === restoredAttempt || files.length) return;
    restoredAttempt = attempt.localId;
    files = uploadedTaskFiles(attempt.params.attachments);
    attachments.restoreDraft();
  }
  function syncSecrets() {
    if (state.closed || !attachments) return;
    attachments.setSecretAttachable(secrets.attachable() && !state.busy);
    restoreFiles();
    const chips = secrets.chipsHtml();
    if (lastChips !== chips) {
      lastChips = chips;
      attachments.refresh();
    }
    secrets.wireChips(root);
    secrets.wireStatus(root, { showError: errorLine.hidden });
    paintPress();
  }

  attachments = mountComposerAttachments(root, {
    ids: { input: INPUT_ID },
    upload: (file, base64, transfer) => uploadTaskFile({ deviceId, projectId, callRpc }, file, base64, transfer),
    onError: (message) => say(message),
    accepting: () => !state.busy && !secrets.pending(),
    readAttachments: () => files,
    writeAttachments: (entries) => { files = entries; },
    projectOnlySecrets: true, onSecret: secrets.open, extraChipsHtml: secrets.chipsHtml, wireExtraChips: secrets.wireChips,
    hasExtra: secrets.hasContent,
    onChange: () => {
      if (state.closed) return;
      if (errorLine.textContent === FAILED_ATTACHMENT_NOTE && !attachments?.hasFailed()) say("");
      paintPress();
    },
  });

  const menus = new Map(
    FACETS.map((facet) => [
      facet.name,
      mountFilterMenu(facets, {
        ...facet,
        cacheAddress: uiAddress({ deviceId, entityId: projectId, view: "task-composer", kind: "menu", sub: facet.name }),
        onChange: (chosen) => {
          draft[facet.name] = chosen;
          saveDraft();
          paintMenus();
          paintPress();
        },
      }),
    ]),
  );

  function paintMenus() {
    menus.get("status").update(columnMenuOptions(columns), draft.status);
    menus.get("priority").update(priorityMenuOptions(), draft.priority);
    menus.get("labels").update(labelMenuOptions(labels, draft.labels), draft.labels);
  }

  // ---- the one zone that is ever redrawn -----------------------------------

  // Preserve focus and the workspace-label caret when a catalog update redraws these fields.
  function paintAssignee() {
    const focused = assigneeHost.ownerDocument.activeElement;
    const keepFocus = assigneeHost.contains(focused);
    assigneeHost.innerHTML = assigneeControlHtml(options, state.draft, { prefix: PREFIX, catalog: state.catalog });
    wireAssignee();
    if (!keepFocus) return;
    const field = assigneeHost.querySelector(focused.id ? `#${focused.id}` : "[data-agent-choice-toggle]");
    field?.focus({ preventScroll: true });
    if (typeof focused.selectionStart === "number") {
      field?.setSelectionRange(focused.selectionStart, focused.selectionEnd, focused.selectionDirection);
    }
  }

  function wireAssignee() {
    wireAssigneeControl(assigneeHost, state.draft, {
      prefix: PREFIX,
      onDraft: (next) => {
        const reshaped = assigneeDraftReshapes(state.draft, next);
        state.draft = next;
        saveDraft(!reshaped);
        if (reshaped) paintAssignee();
        else wireAssignee();
        paintPress();
      },
    });
  }

  // ---- what the form says about itself -------------------------------------

  const waitingOnAWorkspace = () => draftWaitsOnAWorkspace(options, state.draft);

  function pressLabel() {
    if (state.busy) return waitingOnAWorkspace() ? "cutting the workspace…" : "filing…";
    if (attachments?.busy()) return "attaching…";
    if (voiceWait()) return voiceWait();
    return draftStartsWork(options, state.draft) ? "File and start" : "File task";
  }

  function paintPress() {
    filePress.textContent = pressLabel();
    const pending = secrets.pending();
    filePress.disabled = [state.busy, attachments?.busy(), secrets.busy(), pending, voiceWait()].some(Boolean);
    cancelPress.disabled = state.busy || secrets.busy();
    const held = state.busy || Boolean(pending);
    title.disabled = held;
    body.disabled = held;
    levelChoice.disable(held);
    voice?.offer(!held);
    waitingLine.hidden = !(state.busy && waitingOnAWorkspace());
  }

  // ---- dictating the description -------------------------------------------

  // Declared, because the tray paints the press while it is being mounted.
  function voiceWait() {
    return VOICE_WAITS[voice?.phase()] || "";
  }

  function onVoice() {
    if (!voice) return; // still being mounted
    if (Object.values(KEPT_RECORDING_NOTES).includes(errorLine.textContent) && !voice.active()) say("");
    fitBody();
    paintPress();
  }

  /** Once the saved words are in, so text that is ready joins them. */
  function mountVoice() {
    if (state.closed) return;
    voice = mountVoiceMessage(root, {
      key: JSON.stringify(["task-new", deviceId, projectId, starting?.sub || ""]),
      deviceId, inputId: INPUT_ID, words: VOICE_WORDS, onChange: onVoice,
    });
    onVoice();
  }

  function say(message) {
    errorLine.textContent = message || "";
    errorLine.hidden = !message;
  }

  // ---- filing --------------------------------------------------------------

  const cannotFileYet = () => [state.busy, state.closed, attachments?.busy(), secrets.busy(), secrets.pending(), voiceWait()].some(Boolean);

  /** The attachment or recording that has to be settled first. */
  function unsettledNote() {
    if (attachments?.hasFailed()) return FAILED_ATTACHMENT_NOTE;
    return KEPT_RECORDING_NOTES[voice?.phase()] || "";
  }

  /** Ready to be filed, or the reason it is not. */
  function refuses() {
    if (cannotFileYet()) return "busy";
    draft.title = title.value;
    draft.body = body.value;
    if (!draft.title.trim()) {
      say("A task needs a title.");
      title.focus();
      return "untitled";
    }
    if (refusesWorkerName(assigneeHost, options, state.draft, PREFIX)) {
      say("");
      return "worker-name";
    }
    const unsettled = unsettledNote();
    if (unsettled) say(unsettled);
    return unsettled;
  }

  /** What the answer did not say for itself. Both of these are silent
   *  droppings at the v1 facade rather than refusals, so both are read against
   *  what was sent rather than looked for in the answer. */
  const outcomeOf = (assignee, sent, answer) => ({
    assigneeWentNowhere: Boolean(assignee) && !answer?.task?.assignee,
    attachmentsWentNowhere: attachmentsWentNowhere(sent, answer),
    attachmentCount: sent.length,
  });

  async function sendFiling(assignee, sent) {
    const params = composedTaskParams(draft, { projectId, deviceId, assignee, attachments: sent });
    const formDraft = snapshot();
    if (secrets.hasContent()) await draftRecord.write(formDraft);
    const secretAnswer = await secrets.submit(params, { formDraft });
    if (secretAnswer) return { answer: secretAnswer, secretWrite: true };
    return { answer: await callRpc("tasks.create", params), secretWrite: false };
  }

  async function file() {
    if (refuses()) return;
    state.busy = true;
    say("");
    paintPress();
    const sent = attachments?.attachments() || [];
    try {
      const assignee = draftAssignee(options, state.draft, state.catalog);
      const { answer, secretWrite } = await sendFiling(assignee, sent);
      if (state.closed) return;
      if (!secretWrite) await draftRecord.write(emptyFilingDraft());
      close({ filed: true });
      onFiled?.(answer, { ...outcomeOf(assignee, sent, answer), secretWrite });
    } catch (error) {
      if (state.closed) return;
      state.busy = false;
      say(assignRefusalText(messageOf(error)));
      syncSecrets();
    }
  }

  function closeSecrets() {
    if (!secretForm) secrets.dispose();
    else secrets.closeModal();
  }

  function leaveTray(filed, discarded) {
    attachments.dispose();
    if (discarded) attachments.clear();
    else if (!filed && !state.busy && !secrets.pending() && files.length) filingTrays.set(trayKey, files);
  }

  function close({ filed = false, discarded = false } = {}) {
    if (state.closed) return;
    state.closed = true;
    leaveTray(filed, discarded);
    stopCatalog?.();
    voice?.dispose();
    closeSecrets();
    draftRecord.dispose();
    menus.forEach((menu) => menu.dispose());
    host.innerHTML = "";
    onClosed?.({ filed });
  }

  const asOpened = () => Boolean(starting) && draft.title === starting.title
    && draft.body === starting.body && !draft.labels.length;

  function openOnStartingWords() {
    if (state.closed || composerHasContent(draft, attachments)) return;
    draft.title = starting.title;
    draft.body = starting.body;
    paintWords();
    if (root.contains(root.ownerDocument.activeElement)) {
      body.focus();
      body.setSelectionRange(0, 0);
    }
  }

  /// Escape throws the draft away, so it asks first — but only when there is a
  /// draft to throw. An empty form shuts on the first press, because making
  /// somebody confirm that they typed nothing is the confirm nobody reads.
  const holdsAnything = () =>
    composerHasContent(asOpened() ? {} : draft, attachments) || secrets.hasContent() || Boolean(voice?.active());

  async function confirmDiscard() {
    if (holdsAnything()) {
      const sure = await confirmAction({
        title: "Throw this task away?",
        intro: `Nothing has been filed. The title, the description${voice?.active() ? ", the recording" : ""} and anything attached go with it.`,
        confirmLabel: "Discard",
        cancelLabel: "Keep writing",
        danger: true,
      });
      return sure && !state.closed;
    }
    return true;
  }

  async function cancel() {
    if (state.busy || secrets.busy()) return;
    if (secrets.pending()) { close(); return; }
    if (!await confirmDiscard()) return;
    if (secrets.hasContent() || secrets.refused()) {
      try { await secrets.discard(); }
      catch (error) { say(messageOf(error)); return; }
    }
    voice?.discard();
    await draftRecord.write(emptyFilingDraft());
    close({ discarded: true });
  }

  // ---- the keyboard --------------------------------------------------------

  const filingShortcut = (event) => (event.metaKey || event.ctrlKey) && event.key === "Enter";

  title.onkeydown = (event) => {
    draft.title = title.value;
    if (filingShortcut(event)) {
      event.preventDefault();
      void file();
      return;
    }
    // Enter in a one-line field means "I am done with this line", and the next
    // line is the description — not a send. A title is rarely the whole task.
    if (event.key === "Enter") {
      event.preventDefault();
      body.focus();
    }
  };
  title.oninput = () => {
    draft.title = title.value;
    saveDraft(true);
  };
  body.oninput = () => {
    draft.body = body.value;
    saveDraft(true);
  };
  body.onkeydown = (event) => {
    if (!filingShortcut(event)) return;
    event.preventDefault();
    void file();
  };
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    void cancel();
  });

  filePress.onclick = () => void file();
  cancelPress.onclick = () => void cancel();

  paintMenus();
  paintAssignee();
  syncSecrets();
  title.focus();
  if (starting) void draftRecord.ready.then(openOnStartingWords);
  void draftRecord.ready.then(mountVoice);

  function showCatalog(offered) {
    if (state.closed || state.catalog === offered) return;
    state.catalog = offered;
    if (assigneeHost.querySelector(".agent-choice")) paintAssignee();
  }

  const stopCatalog = catalog === null ? watchComposerCatalog(deviceId, showCatalog) : null;

  return {
    close, syncSecrets,
    /// What the caller's own repaint must not disturb. The pane asks this
    /// before it decides whether a push may take the composer away.
    isOpen: () => !state.closed,
  };
}
