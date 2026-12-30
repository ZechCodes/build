import reviewFixture from "../../../fixtures/api/v1/tasks.review.get.json" with { type: "json" };
import pullRequestFixture from "../../../fixtures/api/v1/tasks.review.open.json" with { type: "json" };
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";

export const SELECT_SOURCES = {
  "core/agentChoice.js": "task controls / compose / sheets",
  "core/agentModes.js": "device settings",
  "core/agentRail.js": "new conversation / clear conversation",
  "core/agentRolesPanel.js": "device settings",
  "core/captureDecision.js": "task controls",
  "core/composeView.js": "compose",
  "core/composerSettings.js": "dynamic model picker",
  "core/createWorkspaceEnvironmentDraft.js": "new environment",
  "core/createWorkspaceWizardRender.js": "task controls / new environment / workspace advanced folders",
  "core/createWorkspaceLegacy.js": "task controls",
  "core/defaultHarness.js": "device settings",
  "core/diffSort.js": "task controls",
  "core/dynamicModelPicker.js": "dynamic model picker",
  "core/harnessDefaults.js": "local settings / workspace settings",
  "core/httpTransportControls.js": "device settings",
  "core/inboxCreate.js": "groupedInbox.test.js / project picker",
  "core/inboxCreateAgentForm.js": "groupedInbox.test.js / workspace picker",
  "core/inboxFilterPanel.js": "groupedInbox.test.js / type filter",
  "core/isolation.js": "device settings / project settings",
  "core/levelField.js": "alertBubblesLayout.test.js / level of a new agent or task",
  "core/phoneConsoleMenu.js": "phoneBottomBar.test.js / Terminal source in the phone console menu",
  "core/projectAgentPicker.js": "createProject.test.js / project agent effort",
  "core/projectAgentSetting.js": "device settings",
  "core/projectConsole.js": "project Terminal",
  "core/secretExpiry.js": "secret composer",
  "core/secretEditDialog.js": "secret edit",
  "core/secretInventoryRender.js": "project secret inventory",
  "core/taskReviewLayout.js": "review comparison",
  "core/taskReviewMerge.js": "PR merge",
  "core/taskReviewRender.js": "task review",
  "core/taskWaitingOnRender.js": "task controls / Waiting on prerequisite",
  "core/trackerAssigneeControl.js": "task controls",
  "core/trackerTaskInfo.js": "task controls / Task info",
  "core/transcriptionPanel.js": "transcription settings",
  "core/workspaceReviewForm.js": "Request review",
  "sheets/environmentSettings.js": "environment settings",
  "sheets/newRepo.js": "new project",
  "sheets/workspaceSettings.js": "workspace settings",
  "views/appSettings/newWork.js": "local settings",
  "views/appSettings/transcription.js": "transcription settings",
  "views/appSettings/voice.js": "appSettingsPage.test.js / Voice agent device, model and permissions selectors",
};

export const SELECT_SURFACES = [
  { name: "project Terminal", selectors: ['[aria-label="Terminal source"]'] },
  { name: "local settings", selectors: ["#creationdev", "#defprovider", "[data-harness-model]", "[data-harness-effort]"] },
  { name: "device settings", selectors: ["#device-transport", "[data-agent-mode]", "#defaultharness", "#projectagentharness", "#projectagentmodel", "#projectagenteffort", "[data-capability]", '[data-isolation="select"]'] },
  { name: "transcription settings", selectors: ["#transcription-mode", "#transcription-device", "#transcription-transcriber"] },
  { name: "task controls", selectors: ["#task-status", "#task-priority", "[data-waiting-choice]", "#assign-assignee", "#assign-isolation", "#assign-choice-provider", "#assign-choice-model", "#assign-choice-effort", "#capture-project", "#create-work-isolation", ".diffsort-select", "select.mini"] },
  { name: "new environment", selectors: ["#create-environment-device", "#create-environment-isolation"] },
  { name: "workspace advanced folders", selectors: ["#create-work-isolation", "[data-create-advanced][open]"] },
  { name: "compose", selectors: ["#compose-project", "#compose-choice-provider", "#compose-choice-model", "#compose-choice-effort"] },
  { name: "dynamic model picker", selectors: ["#composer-dynamic-model", "#composer-dynamic-effort"] },
  { name: "workspace settings", selectors: ["#wsdiradd", "#wsdefprovider", "[data-harness-model]", "[data-harness-effort]"] },
  { name: "environment settings", selectors: ["#esisolation"] },
  { name: "project settings", selectors: ['[data-isolation="select"]'] },
  { name: "new project", selectors: ["#nrdevice"] },
  { name: "Request review", selectors: ["#review-create-assignee", "[data-review-for-task]"] },
  { name: "task review", selectors: ["[data-review-snapshot]"] },
  { name: "review comparison", selectors: ["[data-review-snapshot]", 'select[aria-label="Compare changes"]'] },
  { name: "PR merge", selectors: ["[data-pr-merge-remote]"] },
  { name: "new conversation", selectors: ["[data-new-agent-role]"] },
  { name: "clear conversation", selectors: ["[data-clear-detail]", "[data-clear-compact]"] },
  { name: "secret composer", selectors: ["[data-expiry-unit]"] },
  { name: "secret edit", selectors: ["#secret-edit-value-mode", "#secret-edit-expiry", "#secret-edit-audience"] },
  { name: "project secret inventory", selectors: ["#secret-inventory-scope", "#secret-inventory-recipient"] },
];

const catalog = {
  default_provider: "claude_adk", providers: [
    { id: "claude_adk", label: "Claude Code", models: [{ id: "claude-opus-4", label: "Claude Opus 4", supports_effort: true }], efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
    { id: "codex", label: "Codex", models: [{ id: "gpt-6", label: "GPT-6", supports_effort: true }], efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
  ],
};
const device = { id: "select-device", name: "Laptop", status: "online", fingerprint: "fixture-key" };
const project = { id: "select-project", project_id: "select-project", name: "Build", path: "/code/Build", is_git: true, base_branch: "main", isolation_default: "worktree", isolation_effective: "worktree", isolation_available: { rift: true }, sources: [{ id: "source-web", name: "Website", path: "/code/website", is_git: true }] };
const transcription = { mode: "always", transcriber: "server", ready: true, server: { url: "http://127.0.0.1:8000", model: "whisper-1", key_set: false }, command: { program: "", args: [] } };
const settings = { projects_dir: "/code", default_harness: "claude_adk", project_agent: { provider: "claude_adk", model: "claude-opus-4", effort: "high" }, agent_modes: { claude: "headless", codex: "tui" }, role_models: [{ model: "gpt-6", roles: ["implementer"], capability: "scoped" }], isolation: "worktree", isolation_available: { rift: true }, watch_tasks: true, workspace_idle_minutes: 15, workspace_reclaim_build_artifacts: false };
const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", records: "src/core/settingsRecords.js", feed: "src/core/taskFeed.js",
  settings: "src/views/appSettings/newWork.js", transcription: "src/views/appSettings/transcription.js", panels: "src/views/devicePanels.js", methodSupport: "src/core/deviceMethodSupport.js", contexts: "src/core/deviceContexts.js",
  defaults: "src/core/harnessDefaults.js", taskInfo: "src/core/trackerTaskInfo.js", assignee: "src/core/trackerAssigneeControl.js",
  capture: "src/core/captureDecision.js", create: "src/core/createWorkspaceWizard.js", legacyCreate: "src/core/createWorkspaceLegacy.js", sort: "src/core/diffSort.js",
  compose: "src/core/composeView.js", workspace: "src/sheets/workspaceSettings.js", newRepo: "src/sheets/newRepo.js",
  composerSettings: "src/core/composerSettings.js", providers: "src/core/providerCatalog.js", dynamicFixture: "test/dynamicModelFixture.js",
  environment: "src/sheets/environmentSettings.js", environmentCache: "src/core/environmentCache.js", environmentSupport: "src/core/environmentSupport.js",
  project: "src/sheets/projectSettings.js", reviewEntry: "src/core/workspaceReviewEntry.js", tracker: "src/core/trackerCache.js",
  review: "src/core/taskReviewPage.js", reviewSupport: "src/core/taskReviewSupport.js", reviewCache: "src/core/taskReviewCache.js",
  reviewMerge: "src/core/taskReviewMerge.js",
  reviewLifecycle: "src/core/taskReviewLifecycle.js",
  waiting: "src/core/taskWaitingOnRender.js",
  subtasks: "src/core/taskSubtaskSectionRender.js",
  httpControls: "src/core/httpTransportControls.js",
  secretUi: "src/core/secretComposer.js",
  secretEdit: "src/core/secretEditDialog.js",
  secretInventory: "src/core/secretInventoryRender.js",
};
const appModule = { app: modules.app };
const terminalModules = {
  ...appModule, cache: "src/core/localCache.js", feed: "src/core/taskFeed.js",
  console: "src/core/console.js", scope: "src/core/cacheScope.js", directory: "src/core/directoryScope.js",
  support: "src/core/projectTerminalSupport.js",
};
export const selectSurfaceModuleGroups = [modules, terminalModules, ...chatMenuModuleGroups];

async function loadSurfaceModules(page, basePath) {
  // app's circular imports must settle before the individual view modules.
  await loadBrowserModules(page, appModule, basePath);
  await page.evaluate(() => { delete window.__layoutModules; delete window.__layoutModuleError; });
  await loadBrowserModules(page, modules, basePath);
}

async function seedSelectSurface({ name, theme, catalog, device, project, settings, transcription, savedReview, savedPullRequest }) {
  document.documentElement.dataset.theme = theme;
  const m = window.__layoutModules;
  const root = document.querySelector("#root");
  m.app.App.devices = [device];
  m.app.App.selectedDeviceId = device.id;
  const disposers = [];
  window.__selectDispose = async () => { for (const dispose of disposers) await dispose?.(); };
  window.__selectCalls = [];
  const callRpc = async (method, params = {}) => {
    window.__selectCalls.push({ method, params });
    if (method === "models.list") return catalog;
    if (method === "project.list") return { projects: [project] };
    if (method === "workspace.get") return { id: "workspace-1", project_id: project.id, directories: [] };
    if (method === "settings.set") return { ...settings, ...params, agent_modes: { ...settings.agent_modes, ...params.agent_modes } };
    if (method === "transcription.settings") return transcription;
    if (method === "tasks.review.get") return { review: savedReview };
    if (method === "tasks.review.diff") return { stat: { files_changed: 0, insertions: 0, deletions: 0 }, files: [], files_truncated: false, diff_key: "base:head" };
    return settings;
  };
  await m.cache.writeCached(m.records.deviceModelsAddress(device.id), catalog);
  await m.cache.writeCached(m.records.deviceSettingsAddress(device.id), settings);
  await m.cache.writeCached(m.records.projectSettingsAddress(device.id, project.id), project);
  await m.cache.writeCached({ deviceId: device.id, entityId: "", kind: "projects" }, [project]);
  await m.cache.writeCached({ deviceId: "", entityId: "", kind: "devices" }, [device]);
  const scope = { deviceId: device.id, projectId: project.id, taskId: "task-1" };
  const support = { get: true, snapshot: true, diff: true, complete: true, act: true, comments: true };
  await m.reviewSupport.rememberReviewSupport(device.id, { reviews: support });
  if (name === "local settings") {
    await m.settings.mountNewWorkSettings({ root, registerDispose: (dispose) => disposers.push(dispose), isCurrent: () => true });
    m.defaults.mountHarnessDefaults(root, { catalog });
  }
  if (name === "device settings") {
    root.innerHTML = `<div id="device-bridge-panels">${m.panels.devicePanelHostsHtml()}</div>`;
    disposers.push(m.panels.standUpDevicePanels({ bridgeHost: root.firstElementChild, callRpc, device }));
    const transportHost = document.createElement("section");
    root.append(transportHost);
    disposers.push(m.httpControls.mountHttpTransportControls(transportHost, device.id));
  }
  if (name === "transcription settings") {
    document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="11111111-1111-4111-8111-111111111111">');
    await m.methodSupport.rememberDeviceMethodSupport(device.id, ["transcription.settings", "transcription.start"]);
    await m.cache.writeCached({ deviceId: device.id, entityId: "", kind: "transcription" }, transcription);
    m.transcription.mountTranscriptionSettings({ root, registerDispose: (dispose) => disposers.push(dispose), isCurrent: () => true });
  }
  // Render the production page bodies, including both remote and local-folder
  // rows. These surfaces are shared by input and native-select paint checks.
  const wizardFolders = [
    { kind: "remote", remote: "https://github.com/org/api.git", name: "api", base_branch: "main" },
    { kind: "path", path: "/code/shared", name: "shared", base_branch: "main" },
  ];
  if (name === "new environment") {
    root.innerHTML = m.create.createWorkspaceWizardHtml({
      page: 2, newEnvironmentDevices: [device, { id: "other-device", name: "Desktop" }],
      environmentDraft: { deviceId: device.id, name: "Platform", isolation: "", sources: wizardFolders },
    });
  }
  if (name === "workspace advanced folders") {
    root.innerHTML = m.create.createWorkspaceWizardHtml({
      page: 1, target: { kind: "environment", id: "env-1", deviceId: device.id, name: "Platform", sources: project.sources },
      name: "Ship wizard", isolation: "", showAdvanced: true, advancedExpanded: true, addedSources: wizardFolders,
      folderReferences: { environments: [{ deviceId: device.id, name: "Tools", sources: [{ path: "/code/shared" }] }] },
    });
    m.create.wireWizardAdvanced(root);
  }
  if (name === "task controls") {
    const task = { id: "task-1", state: "open", status: "backlog", priority: "medium", labels: [] };
    const info = m.taskInfo.taskInfoHtml(task, { ...scope, columns: [{ id: "backlog", name: "Backlog" }, { id: "review", name: "In review" }], links: [] });
    const options = [{ id: "none", label: "Nobody" }, { id: "workspace", label: "New workspace", form: "workspace" }];
    const draft = { optionId: "workspace", name: "", isolation: "", choiceOpen: true, choice: { provider: "claude_adk", model: "claude-opus-4", effort: "high" } };
    const assignee = m.assignee.assigneeControlHtml(options, draft, { prefix: "assign", catalog });
    const capture = m.capture.captureDecisionHtml(m.capture.captureDecisionModel({ id: "capture-1", text: "Fix selects", state: "needs_input" }), { projects: [project], projectId: project.id });
    root.innerHTML = info + m.subtasks.subtaskSheetHtml() + `<div class="modal-create">${assignee}</div>` + capture + `<div class="modal-create">${m.create.createWorkspaceWizardBodyHtml({ page: 1, target: { kind: "project", id: project.id, deviceId: device.id, name: project.name, label: project.name, sources: project.sources, taskText: "0 tasks" }, name: "", isolation: "", error: "", advancedExpanded:true })}</div><div class="modal-create">${m.legacyCreate.createWorkspaceLegacyBodyHtml({ projectName: project.name, name: "", isolation: "", error: "", busy: false }).replaceAll('create-work-', 'legacy-create-work-')}</div>` + m.sort.diffSortHtml("latest") + '<label>Compact control<select class="mini"><option>First</option><option>Second</option></select></label>';
  }
  if (name === "task controls") {
    const waiting = root.querySelector("[data-task-waiting-on]");
    waiting.innerHTML = m.waiting.waitingOnFrameHtml();
    waiting.hidden = false;
    root.querySelector("[data-waiting-choice]").innerHTML = m.waiting.blockerOptionsHtml([
      { id: "prerequisite", number: 8, title: "Prerequisite" },
      { id: "second-prerequisite", number: 9, title: "Second prerequisite" },
    ], "prerequisite");
  }
  if (name === "compose") {
    root.innerHTML = '<div id="compose"></div>';
    m.compose.initCompose();
    m.compose.openCompose();
    disposers.push(() => m.compose.closeCompose());
  }
  if (name === "dynamic model picker") {
    const offered = m.providers.normalizeModelCatalog({ ...m.dynamicFixture.dynamicModelReply(), dynamic_catalog_supported: true });
    root.innerHTML = '<div style="position:fixed;left:16px;bottom:16px"></div>';
    const slot = root.firstElementChild;
    const control = m.composerSettings.mountComposerSettings(slot, { onChoose: () => {} });
    control.set(offered, "opencode", { provider: "opencode", model: m.dynamicFixture.exactModel, effort: "big" });
    slot.querySelector("button").click();
    disposers.push(control.dispose);
  }
  if (name === "secret composer") {
    const modal = m.secretUi.openSecretModal({ stage: async () => ({ secret_id: "select-secret" }) });
    modal.body.querySelector("[data-expiry-clock]").click();
    modal.body.querySelector('[data-expiry-choice="custom"]').click();
    disposers.push(() => modal.close());
  }
  if (name === "secret edit") {
    const row = { name: "SYNTHETIC", expires_at: null, source: { kind: "project", project_id: project.id } };
    const modal = m.secretEdit.openSecretEditDialog({ row, overlay: root, active: () => true });
    disposers.push(modal.close);
  }
  if (name === "project secret inventory") {
    const grant = {
      secret_id: "select-grant", name: "RELEASE_CONFIG", grant: "agent", status: "available", revision: 1, expires_at: null,
      source: { kind: "agent", project_id: project.id }, origin: { kind: "thread", conversation_id: "release-thread" },
      recipient: { agent_id: "release-agent", owner_id: project.id, conversation_id: "release-thread", generation: "initial" },
    };
    const snapshot = { coverage: { mode: "project", project_id: project.id }, secrets: [grant] };
    const options = { deviceId: device.id, scopeFilter: "", recipientFilter: "", agentName: () => "Release agent", audit: {} };
    root.innerHTML = `<section class="secret-inventory">${m.secretInventory.inventoryRowsHtml(snapshot, options)}</section>`;
  }
  if (name === "workspace settings") {
    disposers.push(m.workspace.openWorkspaceSettings({ id: "workspace-1", name: "Select styling", workspaceKey: `${device.id}/workspace-1` }, { callRpc, catalog, deviceId: device.id }));
  }
  if (name === "environment settings") {
    const environment = {
      environment_id: "select-environment", name: "Build environment", home_path: project.path,
      sources: project.sources.map(source => ({ ...source, base_branch: "main", remote: "git@github.com:example/website.git" })),
      isolation: null, isolation_effective: "worktree", project_ids: [project.id],
    };
    await m.cache.writeCached(m.environmentCache.environmentsAddress(device.id), [environment]);
    await m.environmentSupport.rememberEnvironmentSupport(device.id, { environments: { list: true, environmentRename: true } });
    m.environment.openEnvironmentSettings(environment.environment_id, {
      deviceId: device.id,
      callRpc: (method, params) => method === "environment.list" ? Promise.resolve({ environments: [environment] }) : callRpc(method, params),
    });
    disposers.push(() => root.ownerDocument.querySelector("#esclose")?.click());
  }
  if (name === "project settings") {
    m.project.openProjectSettings(project.id, { callRpc, deviceId: device.id });
    disposers.push(() => root.ownerDocument.querySelector("#pscancel")?.click());
  }
  if (name === "new project") {
    m.newRepo.openNewRepo(() => {}, { devices: [device, { ...device, id: "desktop", name: "Desktop" }], defaultDeviceId: device.id, callRpcFor: () => callRpc });
  }
  if (name === "Request review") {
    await m.cache.deleteCached(await m.cache.cachedAddresses({ deviceId: device.id, entityId: project.id, kind: "task-review" }));
    await m.cache.writeCached(m.tracker.tasksAddress(device.id, project.id), { tasks: [{
      id: "work-select", number: 367, title: "Style select menus", state: "open", links: { workspace_ids: ["workspace-1"] },
    }], columns: [] });
    await m.cache.writeCached({ deviceId: device.id, entityId: "", kind: "workspaces" }, [{
      id: "workspace-1", project_id: project.id, name: "Select styling", directories: [{
        id: "dir-api", source_id: "source-web", name: "Website", is_git: true, branch: "main", base_branch: "main",
      }],
    }]);
    await m.reviewSupport.rememberReviewSupport(device.id, { reviews: { ...support, pullRequests: true, open: true, forTask: true } });
    const entry = m.reviewEntry.mountWorkspaceReviewEntry(root, { ...scope, workspaceId: "workspace-1", callRpc });
    disposers.push(entry.dispose);
  }
  if (name === "task review" || name === "review comparison") {
    savedReview.destinations = [{ snapshot_id: savedReview.snapshots[0].id, directory_id: "dir-api", source_path: "/code/Build", branches: ["main", "release"], remotes: [{ name: "origin", branches: ["main"] }, { name: "backup", branches: ["main"] }], live_head: "3".repeat(40) }];
    savedReview.actions = [];
    await m.reviewCache.writeReviewRecord(scope, savedReview, 1);
    const dedicated = name === "review comparison";
    const review = m.review.mountTaskReviewPage(dedicated ? root.querySelector("[data-task-review]") : root, {
      ...scope, callRpc, taskHeaderOutside: dedicated, reviewRoute: { revision: 1, mode: "all" },
      workspaces: () => [{ id: "workspace-1", name: "Select styling" }], task: () => ({ id: "task-1" }),
    });
    disposers.push(review.dispose);
  }
  if (name === "PR merge") {
    const prScope = { ...scope, taskId: "task-pr-select" };
    const prReview = { ...savedPullRequest, task_id: prScope.taskId };
    const snapshot = prReview.snapshots[0];
    prReview.destinations = prReview.bindings.map((binding) => ({
      snapshot_id: snapshot.id, directory_id: binding.directory_id, source_path: binding.source_repository,
      branches: ["main"], remotes: [{ name: "origin", branches: ["main"] }, { name: "backup", branches: ["release"] }],
    }));
    const sync = prReview.bindings.map((binding) => ({ directory_id: binding.directory_id,
      health: "current", received_head: binding.last_received_head, target_head: "1".repeat(40) }));
    await m.reviewSupport.rememberReviewSupport(device.id, { reviews: { ...support, pullRequests: true, merge: true, close: true } });
    await m.reviewCache.writeReviewReply(prScope, { review: prReview, sync }, 1);
    const record = (await m.cache.readCached(m.reviewCache.reviewAddress(prScope))).value;
    const body = root.querySelector("#tabbody");
    body.innerHTML = '<section class="task-review"><div data-review-controls></div><div data-review-git-actions></div></section>';
    const options = {
      ...prScope, snapshot: record.review.snapshots[0], review: record.review, record,
      support: await m.reviewSupport.readReviewSupport(device.id),
      repository: m.reviewCache.createTaskReviewRepository({ ...prScope, callRpc }),
    };
    const lifecycle = m.reviewLifecycle.mountTaskReviewLifecycle(body.querySelector('[data-review-controls]'), options);
    const merge = m.reviewMerge.mountTaskReviewMerge(body.querySelector('[data-review-git-actions]'), options);
    disposers.push(lifecycle.dispose, merge.dispose);
    await Promise.all([lifecycle.ready, merge.ready]);
  }
}

async function mountProjectTerminalSelect(page, basePath, theme, preserveDocument) {
  await mountLayout(page, '<div id="shell"><div id="view"><div id="view-body"><main id="root"></main></div><div id="console-region"></div></div></div>', {
    basePath, preserveDocument, styles: '#shell{--inbox-space:0px;height:100vh} #view{min-width:0}',
  });
  await loadBrowserModules(page, appModule, basePath);
  await loadBrowserModules(page, terminalModules, basePath);
  await page.evaluate(async ({ theme, device, project }) => {
    document.documentElement.dataset.theme = theme;
    const m = window.__layoutModules;
    m.app.App.devices = [device];
    m.app.App.route = { name: "project", deviceId: device.id, projectId: project.id };
    await m.cache.writeCached({ deviceId: device.id, entityId: "", kind: "projects" }, [project]);
    for (const source of project.sources) await m.cache.writeCached({ deviceId: device.id,
      entityId: m.directory.directoryCacheId({ project_id: project.id, source_id: source.id, source_path: source.path }), kind: "terminals" }, { tabs: [] });
    await m.support.rememberProjectTerminalSupport(device.id, { term: { projectSources: true } });
    const mounted = m.console.mountConsole(document.querySelector("#console-region"), {
      kind: "project", deviceId: device.id, projectId: project.id, cacheScope: m.scope.scopeFor(device.id),
    });
    window.__selectDispose = () => mounted.dispose();
  }, { theme, device, project });
  await page.waitForSelector('[aria-label="Terminal source"]');
  await settled(page);
}

function selectShell(name) {
  // Give the size-contained task pane the same flexible body row as the app.
  if (name === "review comparison") return `<div id="shell"><div id="view"><div id="view-head"></div>
    <div id="view-body"><main id="root" class="surface"><div id="tabbody" class="flush"><div id="task-pane" class="task-surface">
      <div class="task-page review-task-template"><section data-task-review></section><div data-review-decision></div></div>
    </div></div></main></div></div></div>`;
  return name === "PR merge"
    ? '<div id="shell"><div id="view"><div id="view-body"><main id="root" class="surface"><div id="tabbody"></div></main></div></div></div>'
    : '<div id="shell"><div id="view"><div id="view-body"><main id="root" class="surface"></main></div></div></div><div id="scrim" class="scrim"><div id="sheet" class="sheet"></div></div>';
}

export async function mountSelectSurface(page, basePath, name, theme, { preserveDocument = false } = {}) {
  if (name === "project Terminal") return mountProjectTerminalSelect(page, basePath, theme, preserveDocument);
  page.setDefaultTimeout(5000);
  if (name.endsWith("conversation")) {
    await mountChatMenu(page, basePath, "phone", { theme, bigCounts: false, resetCapable: true }, { preserveDocument });
    await page.evaluate(() => {
      // The next surface is mounted in this same document on a shell of its
      // own: the layout goes with the rail, and so does its standing on the body.
      window.__selectDispose = () => {
        window.__menuRail.dispose();
        window.__layoutModules.feed.stopFeed();
        window.__layoutModules.layout.disposeLayout();
        for (const name of ["layout", "layoutPref", "panelFace"]) delete document.body.dataset[name];
        document.body.classList.remove("panel-open", "inbox-collapsed", "inbox-popover-open");
      };
    });
    // The strip's + went with the rail: the form stands where the shell stands
    // it for a link that asks for a new agent.
    if (name === "new conversation") {
      await page.evaluate(() => window.__standMenuRail({ addingAgent: true }));
      await page.waitForSelector("[data-new-agent-role]");
    }
    else {
      await page.locator(".rail-surface-menu .caret").click();
      await page.locator('[data-action="conversation:clear"]').click();
      await page.locator("[data-confirm-ok]").click();
    }
    await settled(page);
    return;
  }
  const markup = selectShell(name);
  const styles = name === "review comparison" ? "" : "#root{padding:16px;overflow:auto} #view{min-width:0}";
  await mountLayout(page, markup, { basePath, preserveDocument, styles });
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: [device] } }));
  await page.route("**/app/downloads", (route) => route.fulfill({ status: 503, json: { detail: "Fixture downloads unavailable" } }));
  await loadSurfaceModules(page, basePath);
  await page.evaluate(seedSelectSurface, { name, theme, catalog, device, project, settings, transcription,
    savedReview: reviewFixture.result.review, savedPullRequest: pullRequestFixture.result.review });
  if (name === "compose") {
    await page.locator("#compose-advanced").click();
    await page.locator('[data-agent-choice-toggle="compose-choice"]').click();
  }
  if (name === "Request review") {
    await page.locator("[data-workspace-review]").click();
    await page.waitForFunction(() => document.querySelector("[data-review-create-form]")?.onsubmit && !document.querySelector("#review-create-assignee")?.disabled
      && document.querySelector("[data-review-for-task]")?.value === "work-select");
  }
  if (name === "PR merge") {
    await page.locator("[data-pr-merge-sheet] summary").click();
    await page.locator('[data-pr-merge-push="dir-api"]').check();
    await page.locator("[data-pr-merge-sheet] summary").click();
  }
  for (const selector of SELECT_SURFACES.find((surface) => surface.name === name).selectors) {
    await page.waitForSelector(selector, { state: "attached", timeout: 5000 });
  }
  await settled(page);
}

export async function openSelectDisclosures(page) {
  await page.evaluate(() => document.querySelectorAll("details:has(select)").forEach((details) => { details.open = true; }));
  await settled(page);
}
