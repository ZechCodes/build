import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

const modules = { inventory: "src/core/secretInventoryRecords.js" };
const session = await useLayoutSession([deviceShim, flowTerminalShim],
  chatOverviewModuleGroups({ ...projectFlowModules, ...modules }).map(Object.values));
const deviceId = "flow-device";
const accountId = "00000000-0000-0000-0000-000000000135";
const projectPath = "#/device/flow-device/project/p/changes";
const workspacePath = "#/device/flow-device/project/p/workspace/child/directory/code/changes";
const projectRoute = `${projectPath}?agent=project-pin&source=docs`;
const grantsLabel = "Secrets this agent can use";

const projectOwner = "project-owner";
const pin = { agent_id: "project-pin", conversation_id: "conversation-project-pin", generation: "project-generation", owner_id: projectOwner };
const worker = { ...pin, agent_id: "project-sibling" };
const workspaceAgent = { agent_id: "child-agent", conversation_id: "conversation-child-agent", generation: "child-generation", owner_id: "child-owner" };
const scope = (identity, environmentId = "env") => ({
  mode: "agent", project_id: "p", include_task_attachments: true, include_environment: true, environmentId, ...identity,
});
const row = (id, name, fields = {}) => ({
  secret_id: id, name, grant: "project", status: "available", revision: 1, expires_at: null,
  origin: { kind: "thread" }, source: { kind: "project", project_id: "p" }, ...fields,
});
const pinGrant = row("sec_pin", "SHARED_NAME", { grant: "agent", source: { kind: "agent", project_id: "p" }, recipient: pin });
const workerGrant = row("sec_worker", "Worker grant", { grant: "agent", source: { kind: "agent", project_id: "p" }, recipient: worker });
const childGrant = row("sec_child", "Workspace grant", { grant: "agent", source: { kind: "agent", project_id: "p" }, recipient: workspaceAgent });
const envGrant = row("sec_environment", "Inherited grant", { grant: "environment", source: { kind: "environment", environment_id: "env" } });
const taskGrant = row("sec_task", "SHARED_NAME", { source: { kind: "task", project_id: "p" },
  origin: { kind: "task_comment", task_id: "task-fixture", comment_id: "comment-fixture" }, attaching_agent_id: worker.agent_id });
const extraRows = Array.from({ length: 16 }, (_, index) => row(`sec_${index}`, `Config ${index}`));

async function openFixture(page, basePath, { hash = projectRoute, snapshots = [], supported = true } = {}) {
  const agentIdentities = Object.fromEntries([pin, worker, workspaceAgent].map(who => [
    who.agent_id, { conversation_id: who.conversation_id, thread_id: who.generation },
  ]));
  await mountProjectFlow(page, basePath, { greeting: false, accountId, modules, agentIdentities });
  await page.evaluate(async ({ deviceId, accountId, hash, pin, worker, workspaceAgent, snapshots, supported }) => {
    const { app, cache, inventory } = window.__layoutModules;
    const project = window.__flowDevices[deviceId];
    const write = (entityId, kind, value, sub) => cache.writeCached({ deviceId, entityId, kind, sub }, value);
    project.record.environment_id = "env";
    window.writeProjects = patch => write("", "projects", [{ ...project.record, ...patch }]);
    await window.writeProjects();
    await write("p", "project-settings", project.record);
    await write("", "environments", [{ environment_id: "env", name: "Build environment" }]);
    window.writeProjectRoster = agents => write(pin.owner_id, "project-agents", { ...project.roster, agents });
    const items = Array.from({ length: 25 }, (_, index) => ({ type: "message", data: {
      sequence: index + 1, role: "agent", body: `Cached transcript message ${index + 1}`, created_at: "2026-10-12T18:00:00Z",
    } }));
    window.writeGeneration = (who, retired = []) => write(who.owner_id, "thread", {
      thread_id: who.generation, thread_generation_revision: retired.length, items: retired.length ? [] : items, retired_thread_ids: retired,
    }, who.conversation_id);
    await window.writeGeneration(pin);
    await window.writeGeneration(workspaceAgent);

    const address = scope => inventory.managementInventoryAddress(deviceId, accountId, scope);
    window.writeInventory = (scope, secrets) => cache.writeCached(address(scope), {
      coverage: scope, secrets, server_now: 1800000000, clock_now: 1800000000, observed_at_ms: Date.now(),
    });
    window.readInventory = async scope => (await cache.readCached(address(scope)))?.value;
    window.writeManagementSupport = management => cache.writeCached(
      inventory.inventoryAddress({ deviceId, accountId }, "secret-management-support"),
      { management, environment: management, taskAttachments: management });
    await window.writeManagementSupport(supported);
    for (const [scope, secrets] of snapshots) await window.writeInventory(scope, secrets);

    history.replaceState(null, "", hash);
    app.App.gated = false;
    app.initRouter();
    app.render();
  }, { deviceId, accountId, hash, pin, worker, workspaceAgent, snapshots, supported });
}

async function greetWithHeldInventory(page) {
  await page.evaluate(async () => {
    const call = window.__flowCall;
    window.grantPulls = [];
    window.__flowCall = async (deviceId, method, params) => {
      if (method === "session.hello") {
        const greeting = await call(deviceId, method, params);
        return { ...greeting, api_version: "3.43.0", events: ["secrets.changed"], capabilities: [
          ...greeting.capabilities, "secrets.attachments", "secrets.sealedUpload", "secrets.metadataEvents",
          "secrets.create", "secrets.list", "secrets.revoke", "secrets.audit", "secrets.management",
          "secrets.inventory", "secrets.edit", "secrets.environmentScope", "tasks.secretAttachments", "tasks.secretDetail",
        ] };
      }
      if (method === "secrets.edit" && window.editGrant) return window.editGrant(params);
      if (method === "project.list") return new Promise(() => {});
      if (method === "secrets.inventory") {
        return new Promise(resolve => window.grantPulls.push({ params, resolve }));
      }
      return call(deviceId, method, params);
    };
    await window.__flowGreet();
  });
}

const trigger = page => page.locator(".rail-head").getByRole("button", { name: grantsLabel });
const panel = page => page.getByRole("region", { name: grantsLabel });
const byId = (page, id) => panel(page).locator(`[data-secret-row][data-patch-key="${id}"]`);

it.each([{ width: 1280, height: 800 }, { width: 390, height: 844 }])(
  "opens effective grants from the selected coordinator header and keeps the chat and keyed rows at $width px",
  async viewport => {
    await session.withPage(async ({ page, basePath }) => {
      const secrets = [pinGrant, taskGrant, envGrant, ...extraRows];
      await openFixture(page, basePath, { snapshots: [[scope(pin), secrets]] });
      await page.locator(".rail-head").getByText("Build coordinator", { exact: true }).first().waitFor();
      expect(await trigger(page).count()).toBe(1);
      const composer = page.locator("#rail-footer textarea");
      await composer.fill("Draft stays with this chat");
      await page.getByText("Cached transcript message 25", { exact: true }).waitFor();
      await composer.evaluate(input => {
        const thread = document.querySelector("#rail-body");
        thread.scrollTop = 125;
        input.setSelectionRange(2, 7, "backward");
        window.liveChat = { input, thread, top: thread.scrollTop };
      });

      await trigger(page).click();
      const heading = panel(page).getByRole("heading", { name: grantsLabel });
      await heading.waitFor();
      expect(await heading.evaluate(node => document.activeElement === node)).toBe(true);
      expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toMatchObject({
        agent: pin.agent_id, agentView: "secrets", sourceId: "docs",
      });
      for (const label of ["Environment", "Project", "This agent"]) {
        expect(await panel(page).getByRole("heading", { name: label, exact: true }).isVisible()).toBe(true);
      }
      expect(await panel(page).getByText("SHARED_NAME", { exact: true }).count()).toBe(2);
      expect(await byId(page, taskGrant.secret_id).getByRole("link", { name: "Task comment" }).getAttribute("href"))
        .toContain("/tasks/task-fixture/c/comment-fixture");

      const copy = byId(page, "sec_3").getByRole("button", { name: "Copy ID" });
      await copy.focus();
      await copy.evaluate(node => {
        const scroller = node.closest(".chat-secret-grants-scroll");
        scroller.scrollTop = 160;
        window.liveGrant = { node, scroller, top: scroller.scrollTop };
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: text => { window.copied = text; } } });
      });
      await page.evaluate(({ coverage, secrets }) => window.writeInventory(coverage, secrets), {
        coverage: scope(pin), secrets: secrets.map(item => item.secret_id === "sec_3" ? { ...item, name: "Z reordered", revision: 2 } : item),
      });
      await panel(page).getByText("Z reordered").waitFor();
      expect(await copy.evaluate(node => node === window.liveGrant.node && node === document.activeElement
        && window.liveGrant.scroller.scrollTop === window.liveGrant.top && window.liveGrant.top > 0)).toBe(true);
      await copy.press("Enter");
      expect(await page.evaluate(() => window.copied)).toBe("sec_3");
      expect(await byId(page, "sec_3").getByRole("button", { name: "Audit" }).count()).toBe(1);
      expect(await byId(page, "sec_3").getByRole("button", { name: "Revoke" }).count()).toBe(1);

      await page.evaluate(() => history.back());
      await trigger(page).waitFor();
      expect(await trigger(page).evaluate(node => document.activeElement === node)).toBe(true);
      expect(await composer.evaluate(input => {
        const { thread, top } = window.liveChat;
        return {
          same: input === window.liveChat.input && thread === document.querySelector("#rail-body"),
          value: input.value, selection: [input.selectionStart, input.selectionEnd, input.selectionDirection],
          sameScroll: top > 0 && thread.scrollTop === top,
        };
      })).toEqual({ same: true, value: "Draft stays with this chat", selection: [2, 7, "backward"], sameScroll: true });
      expect(await page.evaluate(() => location.hash)).toBe(projectRoute);
    }, viewport);
  }, 30_000,
);

it("rejects a held pull after switching identities on a shared conversation and between rail owners", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: `${projectRoute}&agentView=secrets`, snapshots: [
      [scope(pin), []], [scope(worker), [workerGrant]], [scope(workspaceAgent), [childGrant]],
    ] });
    await panel(page).getByText("No secrets.", { exact: true }).waitFor();
    await greetWithHeldInventory(page);
    await page.waitForFunction(() => window.grantPulls.some(pull => pull.params.agent_id === "project-pin"));

    // A bubble switch on the same owner must retire the earlier pull even
    // when both agents point at the same canonical transcript generation.
    await page.locator('[data-agent="project-sibling"]').click();
    await trigger(page).click();
    await byId(page, workerGrant.secret_id).waitFor();
    await page.waitForFunction(() => window.grantPulls.some(pull => pull.params.agent_id === "project-sibling"));
    await page.evaluate(grant => {
      const { params, resolve } = window.grantPulls.find(pull => pull.params.agent_id === "project-pin");
      const { limit: _limit, after: _after, ...coverage } = params;
      resolve({ basis: "first", coverage, secrets: [grant], server_now: 1800000000, next: null });
    }, pinGrant);

    await page.evaluate(hash => { location.hash = hash; }, `${workspacePath}?agent=child-agent&agentView=secrets`);
    await byId(page, childGrant.secret_id).waitFor();
    await page.waitForFunction(() => window.grantPulls.some(pull => pull.params.agent_id === "child-agent"));
    await page.evaluate(grant => {
      const { params, resolve } = window.grantPulls.find(pull => pull.params.agent_id === "project-sibling");
      const { limit: _limit, after: _after, ...coverage } = params;
      resolve({ basis: "second", coverage, secrets: [{ ...grant, name: "Late worker reply" }], server_now: 1800000000, next: null });
    }, workerGrant);
    const calls = await page.evaluate(() => window.grantPulls.map(pull => pull.params));
    for (const who of [pin, worker, workspaceAgent]) {
      const { environmentId: _local, ...coverage } = scope(who);
      expect(calls).toContainEqual({ ...coverage, after: null, limit: 100 });
    }
    expect(await byId(page, pinGrant.secret_id).count()).toBe(0);
    expect(await byId(page, workerGrant.secret_id).count()).toBe(0);
    expect(await page.evaluate(async coverage => (await window.readInventory(coverage)).secrets, scope(pin))).toEqual([]);
    expect(await page.evaluate(async coverage => (await window.readInventory(coverage)).secrets, scope(worker))).toEqual([workerGrant]);
    await panel(page).getByRole("button", { name: "Back to chat" }).click();
    await page.locator(".rail-head").getByText("Isolated editor", { exact: true }).first().waitFor();
    expect(await page.evaluate(() => location.hash)).toBe(`${workspacePath}?agent=child-agent`);
  }, { width: 1280, height: 800 });
}, 30_000);

it("hides the old generation on reset and withholds effective grants for ended and provisional identities", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: `${projectRoute}&agentView=secrets`, snapshots: [[scope(pin), [pinGrant]]] });
    await byId(page, pinGrant.secret_id).getByRole("button", { name: "Copy ID" }).focus();
    await page.evaluate(({ pin }) => window.writeGeneration({ ...pin, generation: "reset-generation" }, [pin.generation]), { pin });
    await panel(page).getByText("Secrets are unavailable for this chat.").waitFor();
    expect(await byId(page, pinGrant.secret_id).count()).toBe(0);
    expect(await panel(page).getByRole("heading", { name: grantsLabel }).evaluate(node => document.activeElement === node)).toBe(true);
    const replacement = { ...pin, generation: "reset-generation" };
    await page.evaluate(async ({ replacement, coverage }) => {
      const agents = window.__flowDevices["flow-device"].roster.agents.map(agent => ({
        ...agent, thread_id: replacement.generation, thread_generation_revision: 1, state: "idle",
      }));
      await window.writeProjectRoster(agents);
      await window.writeInventory(coverage, []);
    }, { replacement, coverage: scope(replacement) });
    await panel(page).getByText("No secrets.", { exact: true }).waitFor();
    await page.evaluate(({ coverage, grant }) => window.writeInventory(coverage, [grant]), {
      coverage: scope(replacement), grant: { ...pinGrant, recipient: replacement },
    });
    await byId(page, pinGrant.secret_id).waitFor();
    await page.evaluate(replacement => window.writeProjectRoster(window.__flowDevices["flow-device"].roster.agents.map(agent => ({
      ...agent, thread_id: replacement.generation, thread_generation_revision: 1, state: "ended",
    }))), replacement);
    await panel(page).getByText("Secrets are unavailable for this chat.").waitFor();
    expect(await byId(page, pinGrant.secret_id).count()).toBe(0);
    await page.locator('[data-bubble="add"]').click();
    await page.locator(".rail-head").getByText("New agent", { exact: true }).first().waitFor();
    expect(await panel(page).count()).toBe(0);
    expect(await trigger(page).count()).toBe(0);
  }, { width: 390, height: 844 });
}, 30_000);

it("resolves the coordinator on a workspace deep link and follows cached membership and support", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const origin = `${workspacePath}?agent=project-pin`;
    await openFixture(page, basePath, { hash: `${origin}&agentView=secrets`, snapshots: [
      [scope(pin), [pinGrant, envGrant]], [scope(workspaceAgent), [childGrant]],
    ] });
    await byId(page, envGrant.secret_id).waitFor();

    await page.evaluate(() => window.writeProjects({ archived_at: "2026-12-01" }));
    await panel(page).getByText("Secrets are unavailable for this chat.").waitFor();
    expect(await byId(page, pinGrant.secret_id).count()).toBe(0);
    await page.evaluate(() => window.writeProjects());
    await byId(page, pinGrant.secret_id).waitFor();

    await page.evaluate(() => window.writeProjects({ environment_id: "other-env" }));
    await panel(page).getByText("No saved list yet.").waitFor();
    expect(await byId(page, envGrant.secret_id).count()).toBe(0);
    await page.evaluate(() => window.writeProjects());
    await byId(page, pinGrant.secret_id).waitFor();

    await page.evaluate(() => window.writeManagementSupport(false));
    await panel(page).getByText("Update this device to manage secrets here.").waitFor();
    expect(await byId(page, pinGrant.secret_id).count()).toBe(0);
    await page.evaluate(() => window.writeManagementSupport(true));
    await byId(page, pinGrant.secret_id).waitFor();

    await page.locator('[data-agent="child-agent"]').click();
    await page.locator(".rail-head").getByText("Isolated editor", { exact: true }).first().waitFor();
    expect(await panel(page).count()).toBe(0);
    await trigger(page).click();
    await byId(page, childGrant.secret_id).waitFor();
    await panel(page).getByRole("button", { name: "Back to chat" }).click();
    await trigger(page).waitFor();
    expect(await page.evaluate(() => location.hash)).toBe(`${workspacePath}?agent=child-agent`);
    await trigger(page).click();
    await byId(page, childGrant.secret_id).waitFor();
    // The rail keeps brief visual continuity through the first empty roster.
    // The effective projection must end as soon as that roster is observed.
    await page.evaluate(async ({ deviceId, ownerId }) => {
      const { cache } = window.__layoutModules;
      const address = { deviceId, entityId: ownerId, kind: "row" };
      const { value } = await cache.readCached(address);
      await cache.writeCached(address, { ...value, agents: [] });
    }, { deviceId, ownerId: workspaceAgent.owner_id });
    await panel(page).getByText("Secrets are unavailable for this chat.").waitFor();
    expect(await byId(page, childGrant.secret_id).count()).toBe(0);
  }, { width: 390, height: 844 });
}, 30_000);

it("keeps unsaved Files edits through open, close, Back and Forward without asking to discard", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, {
      hash: "#/device/flow-device/project/p/files?agent=project-pin", snapshots: [[scope(pin), [pinGrant]]],
    });
    await greetWithHeldInventory(page);
    await page.locator('[data-root="code"] .frow[data-path="README.md"]').dblclick();
    await page.locator('[data-file-mode="edit"]').click();
    const editor = page.locator(".file-editor");
    await editor.fill("Local unsaved text");
    await editor.evaluate(node => {
      const { App } = window.__layoutModules.app;
      const guard = App.routeLeaveGuard;
      window.fileBeforeGrants = { node, guardCalls: 0 };
      App.routeLeaveGuard = (...args) => {
        window.fileBeforeGrants.guardCalls += 1;
        return guard(...args);
      };
    });
    const discard = page.getByText("Discard file edits?", { exact: true });
    const open = async () => {
      await trigger(page).click();
      await panel(page).or(discard).first().waitFor();
      expect(await discard.count()).toBe(0);
    };
    await open();
    await panel(page).getByRole("button", { name: "Back to chat" }).click();
    await trigger(page).waitFor();
    await open();
    await page.evaluate(() => history.back());
    await trigger(page).waitFor();
    await page.evaluate(() => history.forward());
    await byId(page, pinGrant.secret_id).waitFor();
    expect(await editor.evaluate(node => ({
      same: node === window.fileBeforeGrants.node, text: node.value, guardCalls: window.fileBeforeGrants.guardCalls,
    }))).toEqual({ same: true, text: "Local unsaved text", guardCalls: 0 });

    await page.evaluate(() => { void window.__layoutModules.app.go({ name: "inbox" }); });
    await discard.waitFor();
    expect(await page.evaluate(() => window.fileBeforeGrants.guardCalls)).toBe(1);
  }, { width: 1280, height: 800 });
}, 30_000);

it("keeps the Changes pane and its commit message input when opening and closing grants", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]]] });
    const input = page.locator('[data-surface="docs"] .csinput');
    await input.fill("Pending commit");
    await input.evaluate(node => {
      window.changesBeforeGrants = { node, pane: document.querySelector("#project-pane") };
    });
    await trigger(page).click();
    await panel(page).waitFor();
    const sameNodes = () => input.evaluate(node => node === window.changesBeforeGrants.node
      && document.querySelector("#project-pane") === window.changesBeforeGrants.pane);
    expect(await sameNodes()).toBe(true);
    await panel(page).getByRole("button", { name: "Back to chat" }).click();
    await trigger(page).waitFor();
    expect(await sameNodes()).toBe(true);
    expect(await input.inputValue()).toBe("Pending commit");
  }, { width: 1280, height: 800 });
}, 30_000);

it("opens grants on a tracker task and keeps the lock after returning to the project", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]], [scope(worker), [workerGrant]]] });
    const trackerHash = "#/device/flow-device/project/p/tasks/task-fixture";
    await page.evaluate(hash => { location.hash = hash; }, trackerHash);
    await page.waitForFunction(() => window.__layoutModules.app.App.route.name === "trackerTask");
    // The rail remains on the project owner as its neighboring page changes.
    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
    expect(await page.evaluate(() => location.hash)).toBe(`${trackerHash}?agent=project-pin&agentView=secrets`);
    await page.locator('[data-agent="project-sibling"]').click();
    await trigger(page).click();
    await byId(page, workerGrant.secret_id).waitFor();
    await page.evaluate(hash => { location.hash = hash; }, projectRoute);
    await page.waitForFunction(() => window.__layoutModules.app.App.route.name === "project");
    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
  }, { width: 1280, height: 800 });
}, 30_000);

it("keeps a closed grant subview out of the project tab URL after an agent switch", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: `${projectRoute}&agentView=secrets`, snapshots: [[scope(pin), [pinGrant]]] });
    await byId(page, pinGrant.secret_id).waitFor();
    await page.locator('[data-agent="project-sibling"]').click();
    expect(await panel(page).count()).toBe(0);
    await page.locator('[data-tab="workspaces"]').click();
    expect(await page.evaluate(() => {
      const route = window.__layoutModules.router.routeFromHash(location.hash);
      return [route.tab, route.agent, route.agentView];
    })).toEqual(["workspaces", "project-sibling", undefined]);
  }, { width: 1280, height: 800 });
}, 30_000);

it("focuses the grants heading and restores the lock from project settings", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, {
      hash: "#/device/flow-device/project/p/settings/general?agent=project-pin", snapshots: [[scope(pin), [pinGrant]]],
    });
    await page.getByRole("heading", { name: "General", level: 1 }).waitFor();
    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
    expect(await panel(page).getByRole("heading", { name: grantsLabel })
      .evaluate(node => node === document.activeElement)).toBe(true);
    await panel(page).getByRole("button", { name: "Back to chat" }).click();
    await trigger(page).waitFor();
    expect(await trigger(page).evaluate(node => node === document.activeElement)).toBe(true);
  }, { width: 1280, height: 800 });
}, 30_000);

async function expectLinkedChat(page, agentId, name) {
  await page.waitForFunction(id => new URLSearchParams(location.hash.split("?")[1]).get("agent") === id, agentId);
  await expect.poll(() => page.locator(".rail-strip > .active").getAttribute("data-agent")).toBe(agentId);
  await page.locator(".rail-who-name").getByText(name, { exact: true }).waitFor();
}

const coordinatorFace = { bubble: '[data-agent="project-pin"]', title: "Build coordinator", agent: pin.agent_id };
const workerFace = { bubble: '[data-agent="project-sibling"]', title: "Docs worker", agent: worker.agent_id };
const workspaceCoordinatorFace = { ...coordinatorFace, bubble: '[data-bubble="project"]' };
const workspaceFace = { bubble: '[data-agent="child-agent"]', title: "Isolated editor", agent: workspaceAgent.agent_id };
const closedFace = { ...coordinatorFace, view: "closed", closed: true };
const grantsFace = { ...coordinatorFace, view: "secrets" };
const historyActions = [
  { name: "another agent", press: workerFace.bubble, next: workerFace },
  { name: "Add agent", press: '[data-bubble="add"]', next: {
    bubble: '[data-bubble="add"]', title: "New agent", newAgent: true,
  } },
  { name: "Chat overview", press: '[data-bubble="overview"]', next: {
    bubble: '[data-bubble="overview"]', title: "Agents", view: "overview",
  } },
  { name: "the active bubble", press: coordinatorFace.bubble, next: closedFace },
  { name: "Back to chat", returnsToChat: true, next: grantsFace },
  { name: "the workspace agent", press: workspaceFace.bubble, workspace: true,
    start: workspaceCoordinatorFace, next: workspaceFace },
  { name: "the workspace coordinator", press: workspaceCoordinatorFace.bubble, workspace: true,
    start: workspaceFace, next: workspaceCoordinatorFace },
  { name: "Escape", mobileOnly: true, next: closedFace },
  { name: "an outside press", mobileOnly: true, next: closedFace },
];

async function expectRailFace(page, { bubble, title, agent, view, newAgent, closed }) {
  await expect.poll(async () => page.locator(`${bubble}.active`).count()).toBe(1);
  const panelHead = page.locator(".rail-head");
  await panelHead.getByText(title, { exact: true }).first().waitFor({
    state: closed || view === "secrets" ? "attached" : "visible",
  });
  await expect.poll(() => page.locator(bubble).getAttribute("aria-expanded")).toBe(String(!closed));
  expect(await page.evaluate(() => {
    const { agent, agentView, newAgent } = window.__layoutModules.router.routeFromHash(location.hash);
    return { agent, view: agentView, newAgent };
  })).toEqual({ agent, view, newAgent });
  expect(await panel(page).count()).toBe(view === "secrets" ? 1 : 0);
}

async function actOnGrants(page, action) {
  if (action.press) await page.locator(action.press).click();
  else if (action.returnsToChat) await panel(page).getByRole("button", { name: "Back to chat" }).click();
  else if (action.name === "Escape") await page.keyboard.press("Escape");
  else await page.locator("#toolbar").dispatchEvent("pointerdown");
}

it.each([1400, 390].flatMap(width => historyActions.filter(action => width === 390 || !action.mobileOnly)
  .map(action => ({ ...action, width }))))("restores matching URL and rail state through Back and Forward after $name at $width px", async action => {
  await session.withPage(async ({ page, basePath }) => {
    const start = action.start || coordinatorFace;
    const recipient = start === workspaceFace ? workspaceAgent : pin;
    const snapshots = [[scope(recipient), [start === workspaceFace ? childGrant : pinGrant]]];
    const hash = action.workspace ? `${workspacePath}?agent=${start.agent}` : projectRoute;
    await openFixture(page, basePath, { hash, snapshots });
    await trigger(page).click();
    await panel(page).waitFor();
    await actOnGrants(page, action);

    if (action.returnsToChat) {
      await expectRailFace(page, start);
      await page.evaluate(() => history.forward());
      await expectRailFace(page, action.next);
    } else {
      await expect.poll(() => panel(page).count()).toBe(0);
    }
    await page.evaluate(() => history.back());
    await expectRailFace(page, start);
    await page.evaluate(() => history.forward());
    await expectRailFace(page, action.next);
  }, { width: action.width, height: 800 });
}, 30_000);

it("keeps grants closed when returning to Settings sections on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, {
      hash: "#/device/flow-device/project/p/settings?agent=project-pin", snapshots: [[scope(pin), [pinGrant]]],
    });
    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
    await page.locator(coordinatorFace.bubble).click();
    await panel(page).waitFor({ state: "hidden" });
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("link", { name: "General", exact: true }).click();
    await page.getByRole("heading", { name: "General", level: 1 }).waitFor();
    await page.getByRole("link", { name: "Settings sections", exact: true }).click();
    await page.waitForFunction(() => !window.__layoutModules.app.App.route.section);
    expect(await page.evaluate(() => window.__layoutModules.app.App.route.agentView)).not.toBe("secrets");
    expect(await panel(page).count()).toBe(0);
  }, { width: 390, height: 800 });
}, 30_000);

it("restores the previous chat across grant history without disturbing a dirty file", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, {
      hash: "#/device/flow-device/project/p/files?agent=project-pin", snapshots: [[scope(pin), [pinGrant]]],
    });
    await greetWithHeldInventory(page);
    await page.locator('[data-root="code"] .frow[data-path="README.md"]').dblclick();
    await page.locator('[data-file-mode="edit"]').click();
    const editor = page.locator(".file-editor");
    await editor.fill("Draft to keep while switching chats");
    await editor.evaluate(node => { window.dirtyEditor = node; });

    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
    await page.locator('[data-agent="project-sibling"]').click();
    await expectLinkedChat(page, worker.agent_id, "Docs worker");
    await page.evaluate(() => history.back());
    const discard = page.getByText("Discard file edits?", { exact: true });
    await page.locator(".rail-who-name").getByText("Build coordinator", { exact: true }).or(discard).first().waitFor();
    expect(await discard.count()).toBe(0);
    await expectLinkedChat(page, pin.agent_id, "Build coordinator");
    await page.evaluate(() => history.forward());
    await expectLinkedChat(page, worker.agent_id, "Docs worker");
    expect(await editor.evaluate(node => node === window.dirtyEditor)).toBe(true);
    expect(await editor.inputValue()).toBe("Draft to keep while switching chats");
  }, { width: 1400, height: 800 });
}, 30_000);

it.each([
  ["from the settings index", false, false],
  ["from General", true, false],
  ["after closing grants in General", true, true],
])("returns to the exact Files page %s", async (_case, detail, close) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, {
      hash: "#/device/flow-device/project/p/files?agent=project-pin", snapshots: [[scope(pin), [pinGrant]]],
    });
    const caller = await page.evaluate(() => location.hash);
    await page.getByRole("button", { name: "Project settings", exact: true }).click();
    const sections = page.getByRole("navigation", { name: "Settings sections" });
    if (detail) await sections.getByRole("link", { name: "General", exact: true }).click();
    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
    if (close) {
      await panel(page).getByRole("button", { name: "Back to chat" }).click();
      await trigger(page).waitFor();
    }
    await sections.getByRole("link", { name: "Sources", exact: true }).click();
    await page.getByRole("heading", { name: "Sources", level: 1 }).waitFor();
    const back = page.locator("[data-settings-return]");
    expect(await back.getAttribute("href")).toBe(caller);
    await back.click();
    await page.waitForFunction(hash => location.hash === hash, caller);
    await page.locator("#project-pane.project-files-page").waitFor();
  }, { width: 1400, height: 800 });
}, 30_000);

const linkedFiles = "#/device/flow-device/project/p/files?agent=project-pin";
const newAgentFiles = "#/device/flow-device/project/p/files?newAgent=1";
const addBubble = '[data-bubble="add"]';
const overviewBubble = '[data-bubble="overview"]';

async function openGrantsThen(page, bubble) {
  await trigger(page).click();
  await byId(page, pinGrant.secret_id).waitFor();
  await page.locator(bubble).click();
}

async function returnThroughSettings(page) {
  await page.getByRole("button", { name: "Project settings", exact: true }).click();
  await page.locator("[data-settings-return]").click();
  await page.locator("#project-pane.project-files-page").waitFor();
}

it.each([
  ["Add agent and the worker bubble", addBubble, workerFace.bubble],
  ["the Chat overview row", overviewBubble, '[data-overview-agent="project-sibling"]'],
  ["a direct new-agent link", null, workerFace.bubble],
])("keeps the selected worker through Settings after %s", async (_name, start, selection) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, {
      hash: start ? linkedFiles : newAgentFiles, snapshots: [[scope(pin), [pinGrant]]],
    });
    if (start) await openGrantsThen(page, start);
    else await page.locator(".rail-who-name").getByText("New agent", { exact: true }).waitFor();
    await page.locator(selection).click();
    await page.locator(".rail-who-name").getByText(workerFace.title, { exact: true }).waitFor();
    await returnThroughSettings(page);
    await expectRailFace(page, workerFace);
  }, { width: 1400, height: 800 });
}, 30_000);

it("restores the worker on Forward after leaving the new-agent chooser", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: linkedFiles, snapshots: [[scope(pin), [pinGrant]]] });
    await openGrantsThen(page, addBubble);
    await page.locator(workerFace.bubble).click();
    await page.locator(".rail-who-name").getByText(workerFace.title, { exact: true }).waitFor();
    await page.evaluate(() => history.back());
    await expectRailFace(page, coordinatorFace);
    await page.evaluate(() => history.forward());
    await expectRailFace(page, workerFace);
  }, { width: 1400, height: 800 });
}, 30_000);

it.each([
  ["the new-agent chooser onto another agent", newAgentFiles, workerFace],
  ["grants onto the current agent", linkedFiles, coordinatorFace],
])("opens chat when a file is dropped from %s", async (_label, hash, target) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash, snapshots: [[scope(pin), [pinGrant]]] });
    if (target === coordinatorFace) {
      await trigger(page).click();
      await byId(page, pinGrant.secret_id).waitFor();
    }
    const dataTransfer = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["Fixture attachment"], "fixture.txt", { type: "text/plain" }));
      return transfer;
    });
    await page.locator(target.bubble).dispatchEvent("drop", { dataTransfer });
    await expectRailFace(page, target);
    await returnThroughSettings(page);
    await expectRailFace(page, target);
  }, { width: 1400, height: 800 });
}, 30_000);

it("replaces the chooser URL with the worker created by the form", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: linkedFiles, snapshots: [[scope(pin), [pinGrant]]] });
    await greetWithHeldInventory(page);
    await openGrantsThen(page, addBubble);
    await page.locator('.rail-harness-picker [data-provider="codex"]').click();
    await page.locator("[data-new-agent-name]").fill("Created worker");
    await page.locator(".thread-composer textarea").fill("Test the worker");
    await page.locator(".composer-send").click();
    await page.waitForFunction(() => window.__flowCalls.some(call =>
      call.method === "thread.post" && call.params.agent_id === "project-created"));
    const created = { bubble: '[data-agent="project-created"]', title: "Created worker", agent: "project-created" };
    await expectRailFace(page, created);
    await returnThroughSettings(page);
    await expectRailFace(page, created);
  }, { width: 1400, height: 800 });
}, 30_000);

async function enterSettings(page) {
  await page.getByRole("button", { name: "Project settings", exact: true }).click();
  await page.locator("[data-settings-return]").waitFor();
}

async function leaveSettings(page) {
  await page.locator("[data-settings-return]").click();
  await page.locator("#project-pane.project-files-page").waitFor();
}

it.each([
  ["Add agent", linkedFiles, addBubble],
  ["Chat overview", linkedFiles, overviewBubble],
  ["a direct new-agent link", newAgentFiles, null],
  ["a grants panel that was closed", linkedFiles, "grants"],
  ["a plain agent link", linkedFiles, null],
])("keeps a worker chosen inside Settings after entering from %s", async (start, hash, preparation) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash, snapshots: [[scope(pin), [pinGrant]]] });
    if (preparation === "grants") {
      await trigger(page).click();
      await byId(page, pinGrant.secret_id).waitFor();
      await panel(page).getByRole("button", { name: "Back to chat" }).click();
      await trigger(page).waitFor();
    } else if (preparation) await page.locator(preparation).click();

    await enterSettings(page);
    await page.locator(workerFace.bubble).click();
    await page.locator(".rail-who-name").getByText(workerFace.title, { exact: true }).waitFor();
    await leaveSettings(page);
    if (start === "a plain agent link") {
      await page.locator(`${workerFace.bubble}.active`).waitFor();
      await page.locator(".rail-who-name").getByText(workerFace.title, { exact: true }).waitFor();
    } else await expectRailFace(page, workerFace);
  }, { width: 1400, height: 800 });
}, 30_000);

it.each([
  ["Add agent", addBubble, { bubble: addBubble, title: "New agent", newAgent: true }],
  ["Chat overview", overviewBubble, { bubble: overviewBubble, title: "Agents", view: "overview" }],
])("keeps %s chosen inside Settings when returning to Files", async (_name, button, face) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: linkedFiles });
    await enterSettings(page);
    await page.locator(button).click();
    await page.locator(`${button}.active`).waitFor();
    await leaveSettings(page);
    await expectRailFace(page, face);
  }, { width: 1400, height: 800 });
}, 30_000);

it("keeps the worker created inside Settings when returning to Files", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: newAgentFiles });
    await greetWithHeldInventory(page);
    await enterSettings(page);
    await page.locator('.rail-harness-picker [data-provider="codex"]').click();
    await page.locator("[data-new-agent-name]").fill("Settings worker");
    await page.locator(".thread-composer textarea").fill("Test the worker");
    await page.locator(".composer-send").click();
    await page.waitForFunction(() => window.__flowCalls.some(call =>
      call.method === "thread.post" && call.params.agent_id === "project-created"));
    await leaveSettings(page);
    await expectRailFace(page, { bubble: '[data-agent="project-created"]', title: "Settings worker", agent: "project-created" });
  }, { width: 1400, height: 800 });
}, 30_000);

it.each([false, true])("keeps the grants state chosen inside Settings (closed %s)", async close => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: newAgentFiles, snapshots: [[scope(pin), [pinGrant]]] });
    await enterSettings(page);
    await page.locator(coordinatorFace.bubble).click();
    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
    if (close) {
      await panel(page).getByRole("button", { name: "Back to chat" }).click();
      await trigger(page).waitFor();
    }
    await leaveSettings(page);
    await expectRailFace(page, close ? coordinatorFace : grantsFace);
  }, { width: 1400, height: 800 });
}, 30_000);

it("restores an explicitly linked Settings rail state on Back and Forward before returning", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: linkedFiles });
    await enterSettings(page);
    await page.locator(workerFace.bubble).click();
    await expectRailFace(page, workerFace);
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("link", { name: "Sources", exact: true }).click();
    await page.getByRole("heading", { name: "Sources", level: 1 }).waitFor();
    await expectRailFace(page, workerFace);
    await page.locator(overviewBubble).click();
    const overview = { bubble: overviewBubble, title: "Agents", view: "overview" };
    await expectRailFace(page, overview);

    await page.evaluate(() => history.back());
    await expectRailFace(page, workerFace);
    await page.evaluate(() => history.forward());
    await expectRailFace(page, overview);
    await page.evaluate(() => history.back());
    await expectRailFace(page, workerFace);
    await leaveSettings(page);
    await expectRailFace(page, workerFace);
  }, { width: 1400, height: 800 });
}, 30_000);

const workspaceRoute = `${workspacePath}?agent=child-agent`;
const settingsRoute = "#/device/flow-device/project/p/settings/secrets";
const descendantEdit = locator => locator.getByRole("button", { name: "Edit", exact: true });
const successorId = "sec_00000000-0000-4000-8000-000000001337";

async function holdEdit(page) {
  await page.evaluate(() => {
    window.editGrant = params => {
      window.editRequest = params;
      return new Promise((resolve, reject) => { window.finishEdit = { resolve, reject }; });
    };
  });
}

async function rememberChat(page) {
  const composer = page.locator("#rail-footer textarea");
  await composer.fill("Draft survives the grant move");
  await page.getByText("Cached transcript message 25", { exact: true }).waitFor();
  await composer.evaluate(input => {
    const thread = document.querySelector("#rail-body");
    thread.scrollTop = 125;
    input.setSelectionRange(2, 7, "backward");
    window.liveChat = { input, thread, top: thread.scrollTop };
  });
  return composer;
}

const railEdits = [
  {
    rail: "project", width: 1280, hash: projectRoute, recipient: pin, grant: taskGrant,
    source: { scope: "task_attachments", project_id: "p" }, successorVisible: true,
  },
  {
    rail: "workspace", width: 390, hash: workspaceRoute, recipient: workspaceAgent, grant: childGrant,
    source: { scope: "agent", project_id: "p", ...workspaceAgent }, successorVisible: false,
  },
];

it.each(railEdits)("edits the keyed $rail rail grant and keeps the chat through settlement and Back", async ({
  rail, width, hash, recipient, grant, source, successorVisible,
}) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash, snapshots: [[scope(recipient), [grant, envGrant]]] });
    await greetWithHeldInventory(page);
    await holdEdit(page);
    const composer = await rememberChat(page);
    await trigger(page).click();
    const keyedRow = byId(page, grant.secret_id);
    await keyedRow.waitFor();
    const edit = descendantEdit(keyedRow);
    await expect.poll(() => edit.count()).toBe(1);
    await edit.click();

    const dialog = panel(page).locator("[data-chat-secret-grants-overlay]").getByRole("dialog");
    await dialog.waitFor();
    expect(await dialog.evaluate(node => !node.closest("[data-chat-secret-grants-list]"))).toBe(true);
    await dialog.getByLabel("Audience").selectOption({ label: "Agent · Build coordinator (Build)" });
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await dialog.getByText("Confirm audience change").waitFor();
    await captureLayout(page, `chat-grant-move-${rail}-${width}.png`);
    await dialog.getByRole("button", { name: "Confirm move" }).click();
    await page.waitForFunction(() => window.editRequest);
    await keyedRow.getByText("Edit pending", { exact: true }).waitFor({ state: "attached" });
    expect(await keyedRow.getByRole("button", { name: "Check edit result" }).count()).toBe(1);
    expect(await page.evaluate(() => window.editRequest)).toMatchObject({
      mode: "apply", source, secret_id: grant.secret_id, expected_revision: 1,
      destination: { mode: "set", grant: { scope: "agent", project_id: "p", ...pin } },
    });

    await page.evaluate(secret_id => window.finishEdit.resolve({
      status: "accepted", revision: 2, expires_at: null, successor: { secret_id, revision: 1, expires_at: null },
    }), successorId);
    await dialog.waitFor({ state: "detached" });
    await keyedRow.waitFor({ state: "detached" });
    await byId(page, envGrant.secret_id).waitFor();
    expect(await byId(page, successorId).count()).toBe(Number(successorVisible));

    await page.goBack();
    await trigger(page).waitFor();
    expect(await page.evaluate(() => location.hash)).toBe(hash);
    expect(await composer.evaluate(input => {
      const { input: original, thread, top } = window.liveChat;
      return {
        same: input === original && thread === document.querySelector("#rail-body"),
        value: input.value, selection: [input.selectionStart, input.selectionEnd, input.selectionDirection],
        sameScroll: top > 0 && thread.scrollTop === top,
      };
    })).toEqual({ same: true, value: "Draft survives the grant move", selection: [2, 7, "backward"], sameScroll: true });
    await trigger(page).click();
    await byId(page, envGrant.secret_id).waitFor();
    expect(await keyedRow.count()).toBe(0);
    expect(await byId(page, successorId).count()).toBe(Number(successorVisible));
  }, { width, height: width === 390 ? 844 : 800 });
}, 30_000);

it("recovers an edit left pending in project settings from the chat grant row", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const grant = { ...taskGrant, expires_at: 1800007200 };
    // Start on the editor's page. The Changes view can canonicalize its
    // source before an immediate synthetic hash change is handled.
    await openFixture(page, basePath, { hash: settingsRoute, snapshots: [
      [scope(pin), [grant]], [{ mode: "project", project_id: "p", include_task_attachments: true }, [grant]],
    ] });
    await greetWithHeldInventory(page);
    await holdEdit(page);
    const settingsRow = page.locator(`#root [data-secret-row][data-patch-key="${grant.secret_id}"]`);
    await descendantEdit(settingsRow).click();
    const dialog = page.locator("[data-settings-overlay]").getByRole("dialog");
    await dialog.getByLabel("Expiry", { exact: true }).selectOption("none");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await page.waitForFunction(() => window.editRequest);
    const original = await page.evaluate(() => window.editRequest);
    await page.evaluate(() => window.finishEdit.reject(Object.assign(new Error("synthetic reply loss"), { uncertain: true })));
    await dialog.waitFor({ state: "detached" });
    await settingsRow.getByText("Edit pending").waitFor();

    await page.evaluate(hash => { location.hash = hash; }, `${projectRoute}&agentView=secrets`);
    const grantRow = byId(page, grant.secret_id);
    await grantRow.getByText("Edit pending").waitFor();
    expect(await descendantEdit(grantRow).count()).toBe(0);
    await page.evaluate(() => {
      window.editGrant = async params => {
        window.recovery = params;
        return { status: "accepted", revision: 2, expires_at: null };
      };
    });
    await grantRow.getByRole("button", { name: "Check edit result" }).click();
    await grantRow.getByText("Edit pending").waitFor({ state: "detached" });
    await panel(page).getByText("Edit saved.", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.recovery)).toEqual({
      mode: "edit_receipt", source: { scope: "task_attachments", project_id: "p" },
      secret_id: grant.secret_id, operation_id: original.operation_id, expected_revision: 1,
    });
    expect(await page.evaluate(async coverage => (await window.readInventory(coverage)).secrets[0], scope(pin)))
      .toMatchObject({ secret_id: grant.secret_id, revision: 2, expires_at: null });
  }, { width: 1280, height: 800 });
}, 30_000);
