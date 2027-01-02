import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";
import { mountSelectSurface, selectSurfaceModuleGroups } from "./selectSurfaces.mjs";
import { settled } from "./chatMenuSeed.mjs";

// Every visible text-entry renderer, including variants opened below. The
// onboarding gate is source-guarded: its private boot renderer cannot be mounted
// without starting account/transport orchestration. Its pairing field has the
// same code traits as the production Add device sheet captured here.
export const INPUT_SOURCES = {
  "core/inboxCreateAgentForm.js": "workspace and agent labels (covered by inboxCreateAgent)",
  "commentPop.js": "comment popover",
  "core/agentMenuView.js": "toolbar agents",
  "core/agentRail.js": "new conversation",
  "core/editAgent.js": "Edit agent name (covered by editAgentLayout)",
  "core/agentRolesPanel.js": "device settings",
  "core/alertCard.js": "alert answer (covered by alertPanelLayout browser test)",
  "core/captureDecision.js": "task controls",
  "core/changesComposer.js": "changes composer",
  "core/compose.js": "compose",
  "core/composeView.js": "compose",
  "core/composer.js": "new conversation / task comment",
  "core/createProjectForm.js": "createProject.test.js / project name and environment",
  "core/createWorkspaceEnvironmentDraft.js": "new environment",
  "core/createWorkspaceFolders.js": "new environment / workspace advanced folders",
  "core/createWorkspaceWizardRender.js": "task controls / new environment / workspace advanced folders",
  "core/createWorkspaceLegacy.js": "task controls",
  "core/directHttpsEditor.js": "Direct HTTPS setup (covered by directHttpsEditor browser test)",
  "core/dynamicModelPicker.js": "dynamic model picker",
  "core/fileEditor.js": "file editor",
  "core/globalSearchView.js": "global search",
  "core/iconEmoji.js": "emoji search",
  "core/filesUploadActions.js": "New folder",
  "core/filterMenuControl.js": "filter menu / task composer",
  "core/inbox.js": "reroute",
  "core/projectChangesDrafts.js": "saved source draft",
  "core/scopedCompactionEditor.js": "device settings / project settings / workspace settings",
  "core/secretEditDialog.js": "secret edit",
  "core/secretExpiry.js": "secret composer",
  "core/spaceDialog.js": "spaceControls.test.js / New and Edit space name",
  "core/taskBodyEditor.js": "task body and comment",
  "core/taskComposer.js": "task composer",
  "core/taskReviewFeedback.js": "review feedback",
  "core/taskReviewLifecycle.js": "PR merge",
  "core/taskReviewMerge.js": "PR merge",
  "core/taskReviewInlineComposer.js": "review feedback",
  "core/taskReviewVerdictConfirm.js": "reject confirmation",
  "core/taskSubtaskSectionRender.js": "task controls / Add sub-task title",
  "core/taskWaitingOnRender.js": "task controls / Waiting on prerequisite search",
  "core/thread.js": "sending message editor",
  "core/trackerAssigneeControl.js": "task controls / assignee note",
  "core/trackerAssigneePicker.js": "assignee note",
  "core/trackerPaneChrome.js": "Tasks search (covered by taskReviewSummaryLayout)",
  "core/trackerTaskInfo.js": "task controls / Task info labels",
  "core/transcriptionPanel.js": "transcription settings",
  "core/webhookRotateDialog.js": "webhook rotation one-time credential (covered by webhookSettings browser test)",
  "core/workspaceLifecycleSetting.js": "device settings",
  "core/workspaceRefPicker.js": "workspace refs",
  "core/workspaceReviewForm.js": "Request review",
  "sheets/addDevice.js": "pairing",
  "sheets/addByUrl.js": "Add by URL",
  "sheets/browser.js": "directory browser",
  "sheets/environmentSettings.js": "environment settings / environment remote",
  "sheets/projectGeneral.js": "project settings",
  "sheets/newRepo.js": "new project remote",
  "sheets/projectSourceControls.js": "project settings / project remote",
  "sheets/projectSources.js": "project settings",
  "sheets/workspaceSettings.js": "workspace folder / workspace remote",
  "views/deviceSettings/labelForm.js": "device label",
  "views/gate.js": "source guard only: private onboarding pairing renderer",
  "views/projectTaskStallSettings.js": "project lifecycle",
  "views/settingsPageFrame.js": "device settings / App settings search",
};

// Nonvisual textareas are deliberately included in the source inventory audit,
// but never counted as visible form fields in browser geometry assertions.
export const INPUT_NONVISUAL_SOURCES = {
  "core/composer.js": "aria-hidden, offscreen readonly textarea mirrors the live composer for autoGrow",
  "core/clipboard.js": "temporary transparent readonly textarea used only for clipboard fallback",
};

// Mixed modules remain in INPUT_SOURCES; these controls keep native semantics
// and are excluded from the text-entry CSS selector and browser paint checks.
export const INPUT_TOGGLE_SOURCES = {
  "core/agentMenuView.js": "Show background agents checkbox",
  "core/agentRolesPanel.js": "role checkboxes",
  "core/changesReview.js": "Only changes since my review checkbox",
  "core/diffRender.js": "file selection checkboxes",
  "core/markdownBlocks.js": "markdown task checkboxes",
  "core/taskReviewMerge.js": "optional external Push checkbox",
  "core/watchSetting.js": "watch tasks checkbox",
  "core/workspaceLifecycleSetting.js": "automatic suspension and build output pruning checkboxes",
  "core/workspaceReviewForm.js": "excluded Git directory checkboxes",
  "core/workspaceSuspension.js": "per-workspace automatic suspension checkbox",
  "sheets/browser.js": "Show hidden checkbox",
  "sheets/sourceSyncControls.js": "sync base checkbox",
  "views/appSettings/voice.js": "experimental voice and cross-device context checkboxes",
  "views/appSettings/voiceDebug.js": "private voice logs checkbox",
};
export const INPUT_RANGE_SOURCES = {
  "core/iconUpload.js": "icon crop zoom slider",
  "core/menuSlider.js": "native range slider; task #366 owns its styling",
  "core/videoPlayer.js": "video seek and volume sliders (covered by videoPlayer)",
};
export const INPUT_FILE_SOURCES = {
  "core/iconUpload.js": "hidden project and agent icon file picker",
  "core/filesUploadActions.js": "hidden directory upload picker",
  "core/composer.js": "hidden attachment picker",
  "core/taskComposer.js": "hidden task attachment picker",
};
export const INPUT_RADIO_SOURCES = {
  "core/composerSettingsOptions.js": "model and reasoning choices (covered by composerSettings)",
  "core/secretComposer.js": "secret scope choices (covered by secretComposerLayout)",
  "core/webhookRotateDialog.js": "rotation revoke-now or overlap choices (covered by webhookSettings browser test)",
};

export const INPUT_SURFACES = [
  { name: "secret composer", selectSurface: "secret composer", selectors: ["#secret-key", "#secret-value", "[data-expiry-duration]"] },
  { name: "secret edit", selectSurface: "secret edit", selectors: ["#secret-edit-value", "#secret-edit-seconds"] },
  { name: "device settings", selectSurface: "device settings", selectors: ['input[name="model"]', "#workspaceidlehours"] },
  { name: "transcription settings", selectSurface: "transcription settings", selectors: ["#transcription-url", "#transcription-model", "#transcription-key"] },
  { name: "task controls", selectSurface: "task controls", selectors: ["#task-labels", "[data-waiting-search]", "#task-subtask-input", "#assign-workspace", "#capture-branch", "#capture-answer", "#create-work-input"] },
  { name: "new environment", selectSurface: "new environment", selectors: ["#create-environment-label", "#create-folder-value-0", "#create-folder-label-0", "#create-folder-branch-0", "#create-folder-label-1", "#create-folder-branch-1"] },
  { name: "workspace advanced folders", selectSurface: "workspace advanced folders", selectors: ["#create-work-input", "[data-create-advanced][open]", "#create-folder-value-0", "#create-folder-label-0", "#create-folder-branch-0", "#create-folder-label-1", "#create-folder-branch-1"] },
  { name: "compose", selectSurface: "compose", selectors: ["#compose-text", "#compose-branch"] },
  { name: "dynamic model picker", selectSurface: "dynamic model picker", selectors: ["dynamic-model-picker input[type=search]"] },
  { name: "workspace folder", selectSurface: "workspace settings", selectors: ["#wslabel", "#wsdirpath", "#wsdirlabel"] },
  { name: "workspace remote", selectSurface: "workspace settings", selectors: ["#wslabel", "#wsdirremote", "#wsdirlabel"] },
  { name: "environment settings", selectSurface: "environment settings", selectors: ["#esdisplay", "#eshome", '[data-field="name"]', '[data-field="path"]', '[data-field="base_branch"]', '[data-field="remote"]'] },
  { name: "environment remote", selectSurface: "environment settings", selectors: ["#esurl", "#eslabel"] },
  { name: "project settings", selectSurface: "project settings", selectors: ["#psproject", '[data-field="name"]', '[data-field="path"]', '[data-field="base_branch"]', '[data-field="remote"]'] },
  { name: "project lifecycle", selectors: ["#psstallprogress", "#psstallreview"] },
  { name: "project remote", selectSurface: "project settings", selectors: ["#psremoteurl", "#pssourcelabel"] },
  { name: "new project remote", selectSurface: "new project", selectors: ["#nrproject", "[data-source-value]", "[data-source-name]", "[data-source-branch]"] },
  { name: "reject confirmation", selectors: ["[data-review-reject-reason]"] },
  { name: "review feedback", selectors: ["[data-review-summary]", "[data-review-inline-composer] textarea"] },
  { name: "PR merge", selectSurface: "PR merge", selectors: ["[data-pr-merge-branch]", "[data-review-close-description]"] },
  { name: "Request review", selectSurface: "Request review", selectors: ["[data-review-title]", "[data-review-description]", "[data-review-base]", "#review-create-assignee"] },
  { name: "new conversation", selectSurface: "new conversation", selectors: ["[data-new-agent-name]", ".rail-composer textarea"] },
  { name: "sending message editor", selectors: [".thread-post-editor textarea"] },
  { name: "pairing", selectors: ["#paircode"] },
  { name: "Add by URL", selectors: ["#bridge-url"] },
  { name: "directory browser", selectors: ["#bdirnew"] },
  { name: "device label", selectors: ["#device-label"] },
  { name: "filter menu", selectors: [".fmenu-search"] },
  { name: "workspace refs", selectors: [".workspace-refsearch"] },
  { name: "emoji search", selectors: [".icon-emoji-search input[type=search]"] },
  { name: "global search", selectors: [".global-search-input"] },
  { name: "toolbar agents", selectors: ['.tb-filter[aria-label^="Search agents and workspaces in "]'] },
  { name: "reroute", selectors: ["[data-reroute-branch]"] },
  { name: "task composer", selectors: [".task-compose-title", ".task-compose-body textarea", ".fmenu-search"] },
  { name: "task body and comment", selectors: ["#task-body-draft", "#task-comment"] },
  { name: "assignee note", selectors: [".modal-create textarea"] },
  { name: "comment popover", selectors: [".cp-input"] },
  { name: "changes composer", selectors: [".csinput"] },
  { name: "saved source draft", selectors: ["[data-recovered-draft] textarea"] },
  { name: "file editor", selectors: [".file-editor"] },
  { name: "New folder", selectors: ['input[aria-label="New folder name"]'] },
];

const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", records: "src/core/settingsRecords.js",
  pairing: "src/sheets/addDevice.js", browser: "src/sheets/browser.js", device: "src/views/deviceSettings.js",
  projectLifecycle: "src/views/projectLifecycle.js",
  addByUrl: "src/sheets/addByUrl.js",
  filter: "src/core/filterMenuControl.js", refs: "src/core/workspaceRefPicker.js", toolbar: "src/core/toolbar.js",
  feed: "src/core/taskFeed.js", inbox: "src/core/inbox.js", taskComposer: "src/core/taskComposer.js",
  taskBodyEditor: "src/core/taskBodyEditor.js",
  task: "src/core/trackerTaskRender.js", assignee: "src/core/trackerAssigneePicker.js", pop: "src/commentPop.js",
  fileUploads: "src/core/filesUploadActions.js", emoji: "src/core/iconEmoji.js",
  changes: "src/core/changesComposer.js", editor: "src/core/fileEditor.js", reviewFeedback: "src/core/taskReviewFeedback.js", reviewConfirm: "src/core/taskReviewVerdictConfirm.js",
  sourceDrafts: "src/core/projectChangesDrafts.js", uiStore: "src/core/localUiStore.js", directoryScope: "src/core/directoryScope.js",
  thread: "src/core/thread.js",
};
export const inputSurfaceModuleGroups = [modules, ...selectSurfaceModuleGroups];

// All data stays in the browser's disposable cache. No fixture opens a bridge
// connection: the device label page uses its existing offline render path.
async function seedInputSurface({ name, theme }) {
  document.documentElement.dataset.theme = theme;
  const m = window.__layoutModules;
  const root = document.querySelector("#root");
  const device = { id: "input-device", name: "Laptop", status: "offline" };
  const project = { id: "input-project", name: "Build", deviceId: device.id, sources: [] };
  const workspace = { id: "input-workspace", name: "Input styling", project_id: project.id, deviceId: device.id };
  const scope = { deviceId: device.id, projectId: project.id, taskId: "input-task" };
  const task = { id: scope.taskId, number: 368, title: "Style text inputs", state: "open", status: "backlog", priority: "medium", labels: [] };
  const options = [{ id: "none", label: "Nobody" }, { id: "workspace", label: "New workspace", form: "workspace" }];
  const disposers = [];
  const dispose = (mounted) => disposers.push(() => mounted?.dispose?.());
  window.__inputDispose = async () => { for (const stop of disposers) await stop(); };
  m.app.App.devices = [device];
  m.app.App.selectedDeviceId = device.id;
  m.app.App.deviceFilter = [];
  const listing = { path: "/code", parent: "/", is_git: false, entries: [{ name: "Build", path: "/code/Build", is_git: true }] };
  const refs = { refs: [{ name: "main", full_ref: "refs/heads/main", kind: "branch", current: true }] };
  const callRpc = async (method) => ({ "fs.list": listing, "git.refs": refs })[method] || {};
  await m.cache.writeCached({ deviceId: "", entityId: "", kind: "devices" }, [device]);
  await m.cache.writeCached({ deviceId: device.id, entityId: "", kind: "projects" }, [project]);
  await m.cache.writeCached({ deviceId: device.id, entityId: "", kind: "workspaces" }, [workspace]);

  const mounts = {
    "project lifecycle"() {
      const row = { project_id: project.id, task_stall_thresholds: { in_progress_secs: 7200, in_review_secs: 86400 } };
      const lifecycle = m.projectLifecycle.mountProjectLifecycle(root, null, {
        context: { deviceId: device.id, rpc: callRpc }, project: () => row, current: () => true,
      });
      root.innerHTML = lifecycle.html(row);
      dispose(lifecycle);
    },
    "sending message editor"() {
      const item = m.thread.provisionalThreadItem({
        operationId: "input-post", message: { body: "Edit these words before sending." }, deliveryStatus: "sending",
      });
      item.data.local_post = { attempted: false };
      root.innerHTML = m.thread.threadHtml({ items: [item] });
    },
    "New folder"() {
      root.innerHTML = '<div class="ftree-list"><div class="frow fdir" data-kind="dir" data-path="docs"><span class="fname">docs</span></div></div>';
      dispose(m.fileUploads.mountFilesUploadActions(root, {
        roots: [{ id: null, label: "Files", scope: { run_id: "input-run" } }],
        capabilities: { uploads: true, createDirectory: true },
        uploads: { enqueue() {}, enqueueDrop: async () => {} }, callRpc: async () => ({ path: "docs/assets" }), onCreated() {},
      }));
      root.querySelector('.frow[data-path="docs"] [data-upload-action="folder"]').click();
    },
    pairing() { disposers.push(m.pairing.openAddDevice(() => {})); },
    "Add by URL"() { disposers.push(m.addByUrl.openAddByUrl(() => {})); },
    "directory browser": async () => {
      await m.cache.writeCached(m.browser.browserListingAddress(device.id, "/code"), listing);
      await m.browser.openBrowser({ title: "Choose a folder", deviceId: device.id, startPath: "/code", allowCreateDirectory: true, callRpc, onChoose: () => {} });
      disposers.push(() => document.querySelector("#bcancel")?.click());
    },
    "device label": async () => {
      await m.cache.writeCached(m.records.deviceSettingsAddress(device.id), { projects_dir: "/code" });
      await m.device.renderDeviceSettings({ root, deviceId: device.id, category: "general", registerDispose: (stop) => disposers.push(stop) });
    },
    "filter menu"() {
      const menu = m.filter.mountFilterMenu(root, { name: "labels", label: "Labels", onChange: () => {} });
      menu.update([{ id: "ui", label: "UI" }], []);
      dispose(menu);
    },
    "workspace refs": async () => {
      const address = { deviceId: device.id, entityId: "input-refs", kind: "refs" };
      await m.cache.writeCached(address, refs);
      dispose(m.refs.mountWorkspaceRefPicker(root, { scope: { entity_id: "input-refs" }, callRpc, cacheScope: { deviceId: device.id, address: () => address } }));
    },
    "emoji search": () => dispose(m.emoji.mountIconEmoji(root, { changed() {}, failed(error) { throw error; } })),
    "global search": async () => {
      m.app.App.route = { name: "project", projectId: project.id, deviceId: device.id };
      await m.feed.startFeed();
      await m.toolbar.initToolbar();
      disposers.push(async () => { await m.toolbar.stopToolbar(); m.feed.stopFeed(); });
    },
    "toolbar agents": async () => {
      m.app.App.route = { name: "workspace", projectId: project.id, workspaceId: workspace.id, deviceId: device.id };
      await m.feed.startFeed();
      await m.toolbar.initToolbar();
      disposers.push(async () => { await m.toolbar.stopToolbar(); m.feed.stopFeed(); });
    },
    reroute() {
      const entry = { key: "capture:input", captureId: "input", captureState: "routed", name: "Restyle inputs", text: "Restyle inputs", state: "open" };
      document.body.classList.add("inbox-collapsed", "inbox-popover-open");
      const rail = document.createElement("aside");
      rail.id = "inbox-rail";
      // Real sibling rows give the popup room inside the list's scroll surface.
      const entries = [entry, ...Array.from({ length: 4 }, (_, index) => ({ ...entry, key: `capture:next-${index}`, captureId: `next-${index}`, name: `Queued work ${index + 1}`, text: `Queued work ${index + 1}` }))];
      const ui = { activeKey: entry.key, rerouteKey: entry.key, projects: [project], rerouteBranchProject: project.id, rerouteBranches: ["main"] };
      rail.innerHTML = `<div id="inbox-list">${entries.map((row) => m.inbox.captureRowHtml(row, ui)).join("")}</div>`;
      document.querySelector("#shell").prepend(rail);
    },
    "task composer"() {
      const composer = m.taskComposer.openTaskComposer(root, { ...scope, projectName: project.name, columns: [{ id: "backlog", name: "Backlog" }], labels: ["ui"], options, callRpc });
      disposers.push(() => composer.close());
    },
    "task body and comment"() {
      root.innerHTML = m.taskBodyEditor.taskBodyEditorHtml + m.task.TASK_COMMENT_BAR;
      const editor = m.taskBodyEditor.createTaskBodyEditor(root, {
        readBody: () => "Style the task body field",
        supported: () => true,
        busy: () => false,
      });
      editor.wire();
      editor.sync();
      editor.open();
      dispose(editor);
    },
    "assignee note"() {
      const picker = m.assignee.openAssigneePicker({ task, options, note: "Review the field styling", callRpc });
      disposers.push(() => picker.close());
    },
    "comment popover"() {
      m.pop.openCommentComposer({ left: 16, bottom: 80 }, () => {}, root);
      disposers.push(() => m.pop.hideCommentPop(root));
    },
    "changes composer"() {
      const composer = m.changes.mountChangesComposer(root, { offers: () => ({ commentable: true, uncommitted: true }), run: async () => {}, readDraft: () => "", writeDraft: () => {} });
      dispose(composer);
    },
    "saved source draft": async () => {
      const entityId = m.directoryScope.directoryCacheId({ project_id: project.id, source_id: "removed-source", source_path: "/old-source" });
      await m.uiStore.writeUiRecord({ deviceId: device.id, entityId, kind: "ui-draft", sub: entityId }, { text: "Saved commit message" });
      dispose(m.sourceDrafts.mountProjectChangesDrafts(root, { deviceId: device.id, project }));
    },
    "file editor"() { dispose(m.editor.mountFileEditor(root, { value: "// The editor preserves its own layout.\nconst styled = true;\n" })); },
    "reject confirmation": () => {
      void m.reviewConfirm.confirmReviewVerdict({ verdict: "reject", revision: 2, count: 0, author: "@Builder" });
      dispose({ dispose() { document.querySelector("[data-confirm-cancel]")?.click(); } });
    },
    "review feedback": async () => {
      root.innerHTML = '<section id="review-feedback"></section><table><tbody data-review-editor-host></tbody></table>';
      const snapshot = { id: "input-snapshot", number: 1 };
      const anchor = { snapshot_id: snapshot.id, directory_id: "input-directory", path: "example.js", side: "new", line: 1 };
      const feedback = m.reviewFeedback.mountTaskReviewFeedback(root.querySelector("#review-feedback"), {
        ...scope, snapshot, taskNumber: task.number, callRpc,
        placeComposer: (row) => root.querySelector("[data-review-editor-host]").append(row),
      });
      dispose(feedback);
      await feedback.ready;
      await feedback.comment(anchor);
    },
  };
  await mounts[name]();
}

async function mountExtraSurface(page, basePath, name, theme) {
  await mountLayout(page, '<div id="shell"><div id="view"><div id="toolbar"></div><div id="view-body"><main id="root" class="surface"></main></div></div></div><div id="scrim" class="scrim"><div id="sheet" class="sheet"></div></div>', {
    basePath, preserveDocument: true, styles: '#root{padding:16px;overflow:auto;min-width:0} #view{min-width:0}',
  });
  page.setDefaultTimeout(15_000);
  await loadBrowserModules(page, { app: modules.app }, basePath);
  await page.evaluate(() => { delete window.__layoutModules; delete window.__layoutModuleError; });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(seedInputSurface, { name, theme });
}

async function openInputVariant(page, name) {
  const variants = {
    "secret edit": async () => {
      await page.selectOption("#secret-edit-value-mode", "replace");
      await page.selectOption("#secret-edit-expiry", "custom");
    },
    "workspace folder": () => page.selectOption("#wsdiradd", "path"),
    "workspace remote": () => page.selectOption("#wsdiradd", "remote"),
    "project remote": () => page.locator("#psaddremote").click(),
    "environment remote": () => page.locator("#esremote").click(),
    "new project remote": () => page.locator("#nraddremote").click(),
    "filter menu": () => page.locator(".fmenu-press").click(),
    "workspace refs": () => page.locator("[data-refpicker-toggle]").click(),
    "global search": () => page.keyboard.press("Control+k"),
    "toolbar agents": () => page.locator('[data-select="agents"]').click(),
    "task composer": () => page.locator(".fmenu-press").first().click(),
  };
  await variants[name]?.();
}

export async function mountInputSurface(page, basePath, name, theme) {
  const surface = INPUT_SURFACES.find((entry) => entry.name === name);
  if (!surface) throw new Error(`Unknown input surface: ${name}`);
  page.setDefaultTimeout(5000);
  if (surface.selectSurface) {
    await mountSelectSurface(page, basePath, surface.selectSurface, theme, { preserveDocument: true });
    await page.evaluate(() => { window.__inputDispose = () => window.__selectDispose?.(); });
  } else await mountExtraSurface(page, basePath, name, theme);
  await page.evaluate(() => {
    const dispose = window.__inputDispose;
    const feed = window.__layoutModules.feed;
    window.__inputDispose = async () => {
      await dispose?.();
      feed.stopFeed();
      ["select-device", "menu-device", "input-device"].forEach((deviceId) => feed.dropFeedDevice(deviceId));
    };
  });
  await openInputVariant(page, name);
  await openInputDisclosures(page);
  for (const selector of surface.selectors) await page.waitForSelector(selector, { state: "attached" });
  await settled(page);
}

export async function openInputDisclosures(page) {
  await page.evaluate(() => document.querySelectorAll("details:has(input, textarea)").forEach((details) => { details.open = true; }));
  await settled(page);
}
