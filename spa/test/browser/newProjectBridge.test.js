import { expect, it } from "vitest";
import { BRIDGE_FIXTURE_TEST_MS, startBridgeProbe } from "../bridgeFixture.js";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { hostedLayoutModule, hostedShellHtml, standHostedLayout } from "./hostedChatShell.mjs";
import { mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = {
  ...hostedLayoutModule,
  wizard: "src/core/createWorkspaceWizard.js", support: "src/core/environmentSupport.js",
  runtime: "src/core/writeOperationRuntime.js", contexts: "src/core/deviceContexts.js",
};
const layout = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));
const initial = { provider: "claude_adk", model: "claude-opus-5-5", effort: "low" };
const override = { provider: "codex_app_server", model: "gpt-6-sol", effort: "high" };

async function openWizard({ home, environments, initial, override }) {
  const { app: { App }, cache, contexts, runtime, support, wizard } = window.__layoutModules;
  const deviceId = "laptop";
  document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="9c5061cc-0adc-45d5-8277-931d89531c01">');
  App.devices = [{ id: deviceId, name: "Laptop", status: "online" }];
  App.selectedDeviceId = deviceId;
  const seed = (kind, value) => cache.writeCached({ deviceId, entityId: "", kind }, value);
  await support.rememberEnvironmentSupport(deviceId, {
    environments: { list: true, create: true, createProject: true, projectOnly: true, addedSources: true },
  });
  const provider = (choice, label) => ({
    id: choice.provider, installed: true, efforts: ["low", "high"],
    models: [{ id: choice.model, label, supports_effort: true }],
  });
  await seed("models", { default_provider: override.provider, providers: [
    provider(initial, "Claude Opus 5.5"), provider(override, "GPT-6 Sol"),
  ] });
  await seed("settings", { project_agent: initial });
  await seed("environments", environments);
  await seed("project-agents-support", { projectWorkers: true });
  await cache.writeCached({ deviceId, entityId: "fs-browser", kind: "listing" }, { path: home, entries: [] });
  contexts.knownDeviceContext(deviceId);

  const service = runtime.deviceWriteOperations(deviceId);
  const greeting = { bridge_epoch: "epoch", journal_incarnation: "journal",
    capabilities: ["bridge.epoch", "environments", "environments.create", "project_only_creation"],
    ack_confirm_methods: ["environment.create", "environment.create_project"] };
  const callRaw = async (method, params, options) => {
    if (method.startsWith("writes.")) return { journal_incarnation: "journal", operations: [] };
    const operation_id = options.write.operation_id;
    window.request = { method, params, operation_id };
    return { ok: true, bridge_epoch: "epoch", write: { phase: "ack", revision: 1, state: "accepted", operation_id } };
  };
  await service.bind({ session: { callRaw }, greeting, active: () => true });
  window.confirmCreation = outcome => service.handleFrame({ type: "writes.confirmed", revision: 2,
    bridge_epoch: "epoch", operation_id: window.request.operation_id, ...outcome });
  await wizard.openCreateWorkspaceWizard({ projectOnly: true, navigate: route => { window.opened = route; } }).ready;
}

// Mount the real conversation using only the project and roster the creation
// flow saved. No agent.list reply can fill in a missing choice.
async function openConversation() {
  const { app: { App }, cache, feed, rail } = window.__layoutModules;
  App.route = window.opened;
  const { deviceId, projectId, agent } = App.route;
  const read = async kind => (await cache.readCached({ deviceId, entityId: "", kind })).value;
  const project = (await read("projects")).find(row => row.project_id === projectId);
  await feed.startFeed();
  rail.mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "project", deviceId, projectId, entityId: project.entity_id, openAgentId: agent, hosted: true,
    call: async method => method === "models.list" ? read("models") : { items: [] },
  });
}

async function createEnvironment(page) {
  await page.locator("#create-project-environment").selectOption("new");
  await page.locator('[data-folder-add="path"]').click();
  await page.locator("#choosecur").click();
  await page.locator("#create-environment-label").fill("Design");
  await page.locator("[data-create-next]").click();
  expect(await page.locator("#create-project-environment").inputValue()).toBe("laptop/draft");
}

for (const fresh of [false, true]) for (const change of [false, true]) {
  it(`opens the bridge's ${change ? "chosen" : "default"} coordinator in a ${fresh ? "new" : "saved"} environment`, async () => {
    const probe = startBridgeProbe("project_agent_browser_probe", { env: { BUILD_TEST_PROJECT_WIZARD: "1" } });
    try {
      const fixture = await probe.next(line => line.home);
      await layout.withPage(async ({ page, basePath }) => {
        page.setDefaultTimeout(10_000);
        await mountLayout(page, hostedShellHtml(), { basePath });
        await loadChatOverviewModules(page, basePath, modules);
        await page.evaluate(standHostedLayout);
        await page.evaluate(openWizard, { ...fixture, initial, override });
        if (fresh) await createEnvironment(page);
        await page.locator("#create-work-input").fill("Release");
        const trigger = page.locator(".project-agent-picker-trigger");
        expect(await trigger.textContent()).toContain("Claude Opus 5.5 · low");
        if (change) {
          await trigger.click();
          await page.locator('[data-agent-picker-provider="codex_app_server"]').click();
          await page.locator('[data-agent-picker-model="gpt-6-sol"]').click();
          await page.locator(".project-agent-picker-effort select").selectOption("high");
          await trigger.click();
          expect(await trigger.getAttribute("aria-expanded")).toBe("false");
        }
        await page.locator("[data-create-go]").click();
        await page.locator('[data-progress-step="agent"]').waitFor();
        await page.waitForFunction(() => window.request);
        const request = await page.evaluate(() => window.request);
        const choice = change ? override : initial;
        expect(request.method).toBe(fresh ? "environment.create" : "environment.create_project");
        expect((request.params.project || request.params).project_agent).toEqual(choice);
        probe.send(request);
        const outcome = await probe.next(line => line.state);
        expect(outcome.state).toBe("succeeded");
        const { conversation, project } = outcome.result;
        expect(conversation.agents).toMatchObject([{ ...choice, id: conversation.pinned_agent_id, state: "idle" }]);
        await page.evaluate(result => window.confirmCreation(result), outcome);
        await page.getByRole("button", { name: "Open project", exact: true }).click();
        await page.waitForFunction(() => window.opened);
        expect(await page.evaluate(() => window.opened)).toMatchObject({
          name: "project", projectId: project.project_id, agent: conversation.pinned_agent_id,
        });
        await page.evaluate(openConversation);
        await page.locator(".composer-model-button").click();
        for (const field of ["model", "effort"]) {
          expect(await page.locator(`input[name="composer-${field}"]:checked`).inputValue()).toBe(choice[field]);
        }
        await page.evaluate(() => window.__layoutModules.runtime.resetWriteOperationRuntime());
      }, { width: 1280, height: 800 });
    } finally {
      await probe.stop();
    }
  }, BRIDGE_FIXTURE_TEST_MS);
}
