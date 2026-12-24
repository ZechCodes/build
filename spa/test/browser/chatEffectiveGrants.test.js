import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow, openFlowOverview, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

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

// #203: Secrets is an item in the chat's ⋮ menu, and the ⋮ is where focus
// comes back to when the grants close.
const menuCaret = page => page.locator(".rail-head .rail-surface-menu .caret");
const secretsItem = page => page.locator('.rail-head .rail-surface-menu .mi[data-action="conversation:secrets"]');
const trigger = page => ({
  click: async () => {
    await menuCaret(page).click();
    await secretsItem(page).click();
  },
  waitFor: () => secretsItem(page).waitFor({ state: "attached" }),
  count: () => secretsItem(page).count(),
  evaluate: fn => menuCaret(page).evaluate(fn),
});
const panel = page => page.getByRole("region", { name: grantsLabel });
const byId = (page, id) => panel(page).locator(`[data-secret-row][data-patch-key="${id}"]`);

it.each([
  { name: "the cached grant", cached: true },
  { name: "the no-saved-list notice", cached: false },
])("paints $name in the first Secrets frame", async ({ cached }) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: cached ? [[scope(pin), [pinGrant]]] : [] });
    await menuCaret(page).click();
    await secretsItem(page).waitFor();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: Number(process.env.SECRETS_FIRST_FRAME_CPU || 4) });

    // Open inside a frame so the observer is already running when the panel
    // first becomes visible, even if mounting it takes more than one frame.
    const first = await page.evaluate(() => new Promise(resolve => {
      function sample() {
        const grants = document.querySelector(".chat-secret-grants");
        if (!grants?.getClientRects().length || getComputedStyle(grants).visibility !== "visible") {
          requestAnimationFrame(sample);
          return;
        }
        const list = grants.querySelector("[data-chat-secret-grants-list]");
        const row = list.querySelector('[data-secret-row][data-patch-key="sec_pin"]');
        resolve({
          cachedRow: Boolean(row?.getClientRects().length),
          noSavedList: list.textContent.includes("No saved list yet."),
        });
      }
      requestAnimationFrame(() => {
        // Exercise the completed cache path at any CPU rate. The held-read
        // test below checks exactly when the fallback fires.
        const schedule = window.setTimeout;
        window.setTimeout = (callback, delay, ...args) => {
          const timer = schedule.call(window, callback, delay, ...args);
          if (delay === 400) window.clearTimeout(timer);
          return timer;
        };
        try {
          document.querySelector('.rail-head .rail-surface-menu [data-action="conversation:secrets"]').click();
        } finally {
          window.setTimeout = schedule;
        }
        sample();
      });
    }));

    expect(first).toEqual({ cachedRow: cached, noSavedList: !cached });
  });
}, 30_000);

async function holdInventorySupportRead(page, fail = false, kind = "secret-management-support") {
  await page.evaluate(({ fail, kind }) => {
    const get = IDBObjectStore.prototype.get;
    const completion = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete");
    const held = new WeakSet();
    let reached, release;
    const waiting = new Promise(resolve => { release = resolve; });
    window.inventoryReadReached = new Promise(resolve => { reached = resolve; });
    Object.defineProperty(IDBTransaction.prototype, "oncomplete", {
      ...completion,
      set(callback) {
        completion.set.call(this, held.has(this) ? event => {
          void waiting.then(() => callback.call(this, event));
        } : callback);
      },
    });
    IDBObjectStore.prototype.get = function (key) {
      if (this.transaction.mode === "readonly" && String(key).includes(`|${kind}|`)) {
        reached();
        if (fail) throw new DOMException("Fixture cache read refused", "SecurityError");
        held.add(this.transaction);
      }
      return get.call(this, key);
    };
    window.releaseInventoryReads = () => {
      IDBObjectStore.prototype.get = get;
      Object.defineProperty(IDBTransaction.prototype, "oncomplete", completion);
      release();
    };
  }, { fail, kind });
}

async function openWhileReadingInventory(page, fail = false) {
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 2000);
  await holdInventorySupportRead(page, fail);
  await menuCaret(page).press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.inventoryReadReached);
}

it.each([true, false])("paints the resolved recipient result first on a Secrets link (eligible: %s)", async eligible => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: "#/inbox", snapshots: [[scope(pin), [pinGrant]]] });
    if (!eligible) {
      await page.evaluate(({ deviceId, agentId }) => window.writeProjectRoster(
        window.__flowDevices[deviceId].roster.agents.map(agent =>
          agent.id === agentId ? { ...agent, state: "ended" } : agent),
      ), { deviceId, agentId: pin.agent_id });
    }
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 2000);
    await holdInventorySupportRead(page, false, "project-agents");
    await page.evaluate(hash => {
      window.firstLinkedSecrets = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          const root = document.querySelector(".chat-secret-grants");
          if (!root) return;
          observer.disconnect();
          resolve(root.querySelector("[data-chat-secret-grants-list]").textContent);
        });
        observer.observe(document.querySelector("#agent-rail"), { childList: true, subtree: true });
      });
      location.hash = hash;
    }, `${projectRoute}&agentView=secrets`);
    await page.evaluate(() => window.inventoryReadReached);
    await page.locator("#rail-panel").waitFor({ state: "attached" });
    expect(await page.locator(".chat-secret-grants").count()).toBe(0);

    await page.evaluate(() => window.releaseInventoryReads());
    const first = await page.evaluate(() => window.firstLinkedSecrets);
    expect(first).toContain(eligible ? pinGrant.name : "Secrets are unavailable for this chat.");
    await page.clock.resume();
  });
}, 30_000);

it.each(["slow", "failed", "never-finishing"])("opens usable Secrets controls with a %s cache read", async outcome => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]]] });
    const entries = await page.evaluate(() => history.length);
    await openWhileReadingInventory(page, outcome === "failed");
    if (outcome === "slow") {
      await secretsItem(page).evaluate(item => {
        item.closest(".splitbtn").querySelector(".caret").click();
        item.click();
      });
      expect(await page.evaluate(() => history.length)).toBe(entries + 1);
      expect(await panel(page).count()).toBe(0);
    }
    if (outcome === "never-finishing") {
      await page.clock.runFor(399);
      expect(await panel(page).count()).toBe(0);
      await page.clock.runFor(1);
      expect(await panel(page).isVisible()).toBe(true);
    } else await page.clock.runFor(400);
    await page.clock.resume();

    const heading = panel(page).getByRole("heading", { name: grantsLabel });
    await heading.waitFor();
    expect(await heading.evaluate(node => document.activeElement === node)).toBe(true);
    expect(await panel(page).getByText("No saved list yet.").count()).toBe(0);
    if (outcome === "failed") await panel(page).getByText("Secrets are unavailable for this chat.").waitFor();
    if (outcome === "slow") {
      await page.evaluate(() => window.releaseInventoryReads());
      await byId(page, pinGrant.secret_id).waitFor();
      expect(await panel(page).count()).toBe(1);
    }
    await panel(page).getByRole("button", { name: "Back to chat" }).press("Enter");
    await panel(page).waitFor({ state: "detached" });
    expect(await menuCaret(page).evaluate(node => document.activeElement === node)).toBe(true);
  });
}, 30_000);

it.each(["Back", "switching chats"])("retires a waiting Secrets open after %s", async leave => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]]] });
    await openWhileReadingInventory(page);
    expect(await panel(page).count()).toBe(0);
    await page.evaluate(({ leave, agent }) => {
      const app = window.__layoutModules.app;
      if (leave === "Back") history.back();
      else void app.go({ ...app.App.route, agent, agentView: undefined });
    }, { leave, agent: worker.agent_id });
    await page.clock.resume();
    await page.waitForFunction(() => !window.__layoutModules.app.App.route.agentView);
    await page.evaluate(() => window.releaseInventoryReads());
    await page.clock.fastForward(1000);
    expect(await panel(page).count()).toBe(0);
  });
}, 30_000);

it("keeps painted grants and Copy ID focus when IndexedDB stands down", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant, taskGrant]]] });
    await trigger(page).click();
    const copy = byId(page, pinGrant.secret_id).getByRole("button", { name: "Copy ID" });
    await copy.waitFor();
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { writeText: () => Promise.resolve() },
      });
    });

    const kind = "fixture-cache-failure";
    await holdInventorySupportRead(page, true, kind);
    expect(await page.evaluate(async ({ deviceId, kind }) => {
      const { cache } = window.__layoutModules;
      await cache.readCached({ deviceId, entityId: "", kind });
      return cache.cacheHealth().state;
    }, { deviceId, kind })).toBe("stood-down");
    await copy.click();
    await panel(page).getByText("Secret ID copied.").waitFor();
    expect(await panel(page).locator("[data-secret-row]").count()).toBe(2);
    expect(await copy.evaluate(node => node === document.activeElement)).toBe(true);

    await page.evaluate(async ({ deviceId, accountId, coverage }) => {
      const { cache, inventory } = window.__layoutModules;
      cache.announceCacheEvidence(inventory.managementInventoryAddress(deviceId, accountId, coverage), {});
      cache.announceCacheEvidence({ deviceId, entityId: "", kind: "projects" }, {});
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, { deviceId, accountId, coverage: scope(pin) });
    expect(await panel(page).locator("[data-secret-row]").count()).toBe(2);
    expect(await copy.evaluate(node => node === document.activeElement)).toBe(true);
  });
}, 30_000);

it("keeps the Secrets panel visible when a phone opens another agent's grants", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]], [scope(worker), [workerGrant]]] });
    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 2000);
    await holdInventorySupportRead(page);
    await page.evaluate(({ agent, oldGrant }) => {
      const host = document.querySelector("#agent-rail");
      const oldPanel = host.querySelector(".chat-secret-grants");
      const seen = { oldRow: false, unavailable: false };
      const observer = new MutationObserver(() => {
        const next = host.querySelector(".chat-secret-grants");
        if (!next || next === oldPanel) return;
        seen.oldRow ||= Boolean(next.querySelector(`[data-patch-key="${oldGrant}"]`));
        seen.unavailable ||= next.textContent.includes("Secrets are unavailable for this chat.");
      });
      observer.observe(host, { childList: true, subtree: true });
      window.finishSecretsHandoff = () => { observer.disconnect(); return seen; };
      window.__layoutModules.app.setChatAgentView(agent, "secrets");
    }, { agent: worker.agent_id, oldGrant: pinGrant.secret_id });
    await page.evaluate(() => window.inventoryReadReached);

    expect(await panel(page).isVisible()).toBe(true);
    expect(await panel(page).locator("[data-secret-row]").count()).toBe(0);
    expect(await panel(page).getByText("Secrets are unavailable for this chat.").count()).toBe(0);
    const composer = page.locator("#rail-footer textarea");
    expect(await composer.count()).toBe(1);
    expect(await composer.isVisible()).toBe(false);
    await page.evaluate(() => window.releaseInventoryReads());
    await page.clock.resume();
    await byId(page, workerGrant.secret_id).waitFor();
    expect(await byId(page, pinGrant.secret_id).count()).toBe(0);
    expect(await page.evaluate(() => window.finishSecretsHandoff())).toEqual({ oldRow: false, unavailable: false });
  }, { width: 390, height: 844 });
}, 30_000);

it("waits for the next inventory when the previous Secrets panel is hidden", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]], [scope(worker), [workerGrant]]] });
    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 2000);
    const attachedWhileHidden = await page.evaluate(() => {
      const { shell } = window.__layoutModules;
      shell.collapseChatOverPage();
      return !shell.chatIsShown() && Boolean(document.querySelector(".chat-secret-grants"));
    });
    expect(attachedWhileHidden).toBe(true);
    await holdInventorySupportRead(page);
    await page.evaluate(agent => window.__layoutModules.app.setChatAgentView(agent, "secrets"), worker.agent_id);
    await page.evaluate(() => window.inventoryReadReached);
    expect(await page.locator(".chat-secret-grants").count()).toBe(0);

    await page.evaluate(() => window.releaseInventoryReads());
    await page.locator(`.chat-secret-grants [data-patch-key="${workerGrant.secret_id}"]`).waitFor({ state: "attached" });
    await page.clock.resume();
  }, { width: 390, height: 844 });
}, 30_000);

/** The strip of bubbles went with the rails (#1667): an agent is picked from
 *  the page's Agents overview, opened by its route. */
async function pickAgent(page, agentId) {
  await openFlowOverview(page);
  await page.locator(`[data-overview-agent="${agentId}"]`).click();
}

/** A project page has no button for the rail's own new agent form since the
 *  strip went (the inbox's create dialog is the visible way); its link still
 *  opens it. */
async function followNewAgentLink(page) {
  await page.evaluate(() => {
    const { app } = window.__layoutModules;
    void app.go({ ...app.App.route, agent: undefined, agentView: undefined, newAgent: true });
  });
  await page.locator(".rail-who-name").getByText("New agent", { exact: true }).waitFor();
}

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
      // The panel heading mounts before the inventory's cached reads finish.
      for (const label of ["Environment", "Project", "This agent"]) {
        await panel(page).getByRole("heading", { name: label, exact: true }).waitFor();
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

    // A switch of agents on the same owner must retire the earlier pull even
    // when both agents point at the same canonical transcript generation.
    await pickAgent(page, worker.agent_id);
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
    await followNewAgentLink(page);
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

    await pickAgent(page, workspaceAgent.agent_id);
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

it("keeps a press on Secrets when the menu finishes opening", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]]] });
    // Pause this reveal before its final keyframe.
    await page.evaluate(() => {
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        const animation = animate.apply(this, args);
        if (this.matches(".rail-surface-menu .splitmenu")) {
          Element.prototype.animate = animate;
          animation.pause();
          animation.effect.updateTiming({ easing: "linear" });
          const duration = animation.effect.getTiming().duration;
          animation.currentTime = duration * 0.94;
          window.grantsMenuReveal = animation;
        }
        return animation;
      };
    });
    const caret = menuCaret(page);
    await caret.click();
    await page.waitForFunction(() => window.grantsMenuReveal);

    // Use the menu's keyboard scrolling, then press the first visible part of
    // Secrets and let the reveal finish before the pointer comes up.
    await caret.press("ArrowDown");
    await page.keyboard.press("End");
    const point = await secretsItem(page).evaluate(row => {
      const box = row.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const y = box.y + 7;
      return {
        x, y, focused: row === document.activeElement,
        hit: row.contains(document.elementFromPoint(x, y)),
      };
    });
    expect(point).toMatchObject({ focused: true, hit: true });
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.evaluate(async () => {
      window.grantsMenuReveal.finish();
      await window.grantsMenuReveal.finished;
    });
    await page.mouse.up();
    await byId(page, pinGrant.secret_id).waitFor();
  }, { width: 1280, height: 800 });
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
    await pickAgent(page, worker.agent_id);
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
    await pickAgent(page, worker.agent_id);
    await page.locator(".rail-who-name").getByText("Docs worker", { exact: true }).waitFor();
    expect(await panel(page).count()).toBe(0);
    await page.locator('[data-tab="changes"]').click();
    expect(await page.evaluate(() => {
      const route = window.__layoutModules.router.routeFromHash(location.hash);
      return [route.tab, route.agent, route.agentView];
    })).toEqual(["changes", "project-sibling", undefined]);
  }, { width: 1280, height: 800 });
}, 30_000);

it("holds Watch and Secrets together in the chat's ⋮ on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]]] });
    await page.locator(".rail-head").getByText("Build coordinator", { exact: true }).first().waitFor();
    await menuCaret(page).click();
    const conversation = page.locator('.rail-head .rail-surface-menu .mi[data-action^="conversation:"]');
    await secretsItem(page).waitFor();
    expect(await conversation.evaluateAll(items => items.map(item => item.dataset.action)))
      .toEqual(["conversation:watch", "conversation:secrets"]);
    const watch = page.locator('.rail-head .rail-surface-menu .mi[data-action="conversation:watch"]');
    expect(await watch.getAttribute("role")).toBe("menuitemcheckbox");
    expect(["true", "false"]).toContain(await watch.getAttribute("aria-checked"));
    // The menu scrolls inside itself on a phone: bring the Conversation group
    // into sight and let the opening motion end before the picture.
    await watch.evaluate(node => node.scrollIntoView({ block: "center" }));
    await page.waitForFunction(() => document.getAnimations()
      .every(animation => animation.effect?.getTiming().iterations === Infinity), null, { timeout: 5000 });
    await captureLayout(page, "chat-menu-watch-secrets-phone.png");
  }, { width: 390, height: 844 });
}, 30_000);

// #442, #279: a project name or a harness learned late re-forms the head. The
// open ⋮ has to outlast that, and so does a press already down on one of its
// rows, or the press goes to the transcript behind it.
const lateHeadChanges = {
  "the project's new name": page => page.evaluate(() => window.writeProjects({ name: "Renamed late" })),
  "the agent's new harness": page => page.evaluate(() => window.writeProjectRoster(
    window.__flowDevices["flow-device"].roster.agents.map(agent => ({
      ...agent, provider: agent.provider === "claude" ? "codex" : "claude",
    })))),
};
it.each([1400, 390].flatMap(width => Object.keys(lateHeadChanges).map(change => ({ width, change }))))("keeps the open ⋮ and a press on it through $change at $width px", async ({ width, change }) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]]] });
    await page.locator(".rail-head").getByText("Build coordinator", { exact: true }).first().waitFor();
    await menuCaret(page).click();
    await secretsItem(page).hover();
    await page.mouse.down();
    const head = await page.locator("#rail-panel").getAttribute("data-head");
    await lateHeadChanges[change](page);
    await page.waitForFunction(was => document.querySelector("#rail-panel").dataset.head !== was, head);
    expect(await secretsItem(page).isVisible()).toBe(true);
    expect(await menuCaret(page).getAttribute("aria-expanded")).toBe("true");
    await page.mouse.up();
    await byId(page, pinGrant.secret_id).waitFor();
  }, { width, height: 800 });
}, 30_000);

it("keeps focus in the open ⋮ through a rebuilt head, and shows and acts on what is current", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]]] });
    await page.locator(".rail-head").getByText("Build coordinator", { exact: true }).first().waitFor();
    await menuCaret(page).press("Enter");
    await secretsItem(page).waitFor();
    await secretsItem(page).focus();
    const limit = page.locator('.rail-head .rail-surface-menu [role="slider"], .rail-head .rail-surface-menu input[type="range"]');
    expect(await limit.getAttribute("aria-valuetext")).not.toContain("200k");
    const head = await page.locator("#rail-panel").getAttribute("data-head");
    await page.evaluate(() => window.writeProjectRoster(window.__flowDevices["flow-device"].roster.agents.map(agent => ({
      ...agent, provider: agent.provider === "claude" ? "codex" : "claude", max_context_tokens: 200000,
    }))));
    await page.waitForFunction(was => document.querySelector("#rail-panel").dataset.head !== was, head);
    expect(await secretsItem(page).evaluate(node => node === document.activeElement)).toBe(true);
    expect(await limit.getAttribute("aria-valuetext")).toContain("200k");
    await page.keyboard.press("Enter");
    await byId(page, pinGrant.secret_id).waitFor();
  }, { width: 1400, height: 800 });
}, 30_000);

it("shuts the open ⋮ when the chat moves to another agent", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]]] });
    await page.locator(".rail-head").getByText("Build coordinator", { exact: true }).first().waitFor();
    await menuCaret(page).click();
    await secretsItem(page).waitFor();
    await page.evaluate(hash => { location.hash = hash; }, `${projectPath}?agent=${worker.agent_id}&source=docs`);
    await page.locator(".rail-who-name").getByText("Docs worker", { exact: true }).waitFor();
    await secretsItem(page).waitFor({ state: "hidden" });
    expect(await menuCaret(page).getAttribute("aria-expanded")).toBe("false");
  }, { width: 1400, height: 800 });
}, 30_000);

it("opens grants from the ⋮ menu by keyboard and restores focus to the ⋮ from project settings", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, {
      hash: "#/device/flow-device/project/p/settings/general?agent=project-pin", snapshots: [[scope(pin), [pinGrant]]],
    });
    await page.getByRole("heading", { name: "General", level: 1 }).waitFor();
    // From the keyboard: the ⋮ opens on Enter, the arrows walk to Secrets.
    await menuCaret(page).focus();
    await page.keyboard.press("Enter");
    const item = secretsItem(page);
    await item.waitFor();
    expect(await item.getAttribute("role")).toBe("menuitem");
    expect(await item.textContent()).toContain(grantsLabel);
    await captureLayout(page, "header-menu-secrets.png");
    for (let step = 0; step < 20 && !(await item.evaluate(node => node === document.activeElement)); step += 1) {
      await page.keyboard.press("ArrowDown");
    }
    await page.keyboard.press("Enter");
    await byId(page, pinGrant.secret_id).waitFor();
    await captureLayout(page, "header-icons-secrets-open.png");
    expect(await panel(page).getByRole("heading", { name: grantsLabel })
      .evaluate(node => node === document.activeElement)).toBe(true);
    await panel(page).getByRole("button", { name: "Back to chat" }).click();
    await trigger(page).waitFor();
    expect(await menuCaret(page).evaluate(node => node === document.activeElement)).toBe(true);
  }, { width: 1280, height: 800 });
}, 30_000);

async function expectLinkedChat(page, agentId, name) {
  await page.waitForFunction(id => new URLSearchParams(location.hash.split("?")[1]).get("agent") === id, agentId);
  await page.locator(".rail-who-name").getByText(name, { exact: true }).waitFor();
}

// What the conversation pane shows and the URL says with it. The strip's
// bubbles, which also marked the face, went with the rails (#1667).
const coordinatorFace = { title: "Build coordinator", agent: pin.agent_id };
const workerFace = { title: "Docs worker", agent: worker.agent_id };
const workspaceFace = { title: "Isolated editor", agent: workspaceAgent.agent_id };
const newAgentFace = { title: "New agent", newAgent: true };
const overviewFace = { title: "Agents", view: "overview" };
const grantsFace = { ...coordinatorFace, view: "secrets" };
const historyActions = [
  { name: "another agent", pick: workerFace.agent, next: workerFace },
  { name: "Add agent", add: "child", workspace: true, start: workspaceFace, next: newAgentFace },
  { name: "the Agents overview", overview: true, next: overviewFace },
  { name: "Back to chat", returnsToChat: true, next: grantsFace },
  { name: "the workspace agent", pick: workspaceFace.agent, workspace: true, start: coordinatorFace, next: workspaceFace },
  { name: "the workspace coordinator", pick: coordinatorFace.agent, workspace: true, start: workspaceFace, next: coordinatorFace },
];

async function expectRailFace(page, { title, agent, view, newAgent }) {
  await page.locator(".rail-head").getByText(title, { exact: true }).first().waitFor({
    state: view === "secrets" ? "attached" : "visible",
  });
  await expect.poll(() => page.evaluate(() => {
    const { agent, agentView, newAgent } = window.__layoutModules.router.routeFromHash(location.hash);
    return { agent, view: agentView, newAgent };
  })).toEqual({ agent, view, newAgent });
  if (view === "secrets") await panel(page).waitFor();
  expect(await panel(page).count()).toBe(view === "secrets" ? 1 : 0);
}

async function actOnGrants(page, action) {
  if (action.pick) await pickAgent(page, action.pick);
  else if (action.add) {
    await openFlowOverview(page);
    await page.locator(`[data-overview-add="${action.add}"]`).click();
  } else if (action.overview) await openFlowOverview(page);
  else await panel(page).getByRole("button", { name: "Back to chat" }).click();
}

it.each([1400, 390].flatMap(width => historyActions.map(action => ({ ...action, width }))))("restores matching URL and rail state through Back and Forward after $name at $width px", async action => {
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

it.each([
  ["Escape", page => page.keyboard.press("Escape")],
  ["a press on the page", page => page.locator("#toolbar").dispatchEvent("pointerdown")],
])("puts the floating panel away on %s and keeps the grants where they were", async (_name, dismiss) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { snapshots: [[scope(pin), [pinGrant]]] });
    await trigger(page).click();
    await byId(page, pinGrant.secret_id).waitFor();
    const place = await page.evaluate(() => ({ hash: location.hash, entries: history.length }));
    await dismiss(page);
    await page.waitForFunction(() => !document.body.classList.contains("panel-open"));
    await panel(page).waitFor({ state: "hidden" });
    expect(await page.evaluate(() => ({ hash: location.hash, entries: history.length }))).toEqual(place);
    await page.locator("#inbox-open").click();
    await byId(page, pinGrant.secret_id).waitFor();
    await expectRailFace(page, grantsFace);
  }, { width: 390, height: 800 });
}, 30_000);

// Back joined a head that was already full of a worker's own controls; the
// name is what says whose conversation this is, so it keeps room to be read.
it.each([
  ["a project worker", projectRoute, worker.agent_id, workerFace.title],
  ["a workspace's agent", `${workspacePath}?agent=${workspaceAgent.agent_id}`, null, workspaceFace.title],
  ["the coordinator from a workspace", `${workspacePath}?agent=${pin.agent_id}`, null, coordinatorFace.title],
])("keeps the name of %s readable in the floating panel's head on a phone", async (_name, hash, pick, title) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash });
    if (pick) await pickAgent(page, pick);
    await page.locator(".rail-who-name").getByText(title, { exact: true }).waitFor({ state: "attached" });
    const facts = await page.locator(".rail-head").evaluate((head) => {
      const box = head.getBoundingClientRect();
      const shown = [...head.children].filter((control) => control.getClientRects().length);
      return {
        name: head.querySelector(".rail-who-name").getBoundingClientRect().width,
        back: Boolean(head.querySelector("[data-chat-back]").getClientRects().length),
        backName: head.querySelector("[data-chat-back]").getAttribute("aria-label"),
        inHead: shown.every((control) => {
          const rect = control.getBoundingClientRect();
          return rect.left >= box.left && rect.right <= box.right;
        }),
      };
    });
    expect(facts.name).toBeGreaterThanOrEqual(40);
    expect(facts).toMatchObject({ back: true, backName: "Back to Inbox", inHead: true });
  }, { width: 390, height: 800 });
}, 30_000);

it("keeps grants closed when returning to Settings sections on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openFixture(page, basePath, {
      hash: "#/device/flow-device/project/p/settings?agent=project-pin", snapshots: [[scope(pin), [pinGrant]]],
    });
    const lock = trigger(page);
    await lock.waitFor();
    await lock.click();
    await byId(page, pinGrant.secret_id).waitFor();
    await panel(page).getByRole("button", { name: "Back to chat" }).click();
    await lock.waitFor();
    await clearFlowPage(page);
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
    await pickAgent(page, worker.agent_id);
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

async function openGrants(page) {
  await trigger(page).click();
  await byId(page, pinGrant.secret_id).waitFor();
}

async function returnThroughSettings(page) {
  await page.getByRole("button", { name: "Project settings", exact: true }).click();
  await page.locator("[data-settings-return]").click();
  await page.locator("#project-pane.project-files-page").waitFor();
}

it.each([
  ["grants and the Agents overview row", linkedFiles],
  ["a direct new-agent link", newAgentFiles],
])("keeps the selected worker through Settings after %s", async (_name, hash) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash, snapshots: [[scope(pin), [pinGrant]]] });
    if (hash === linkedFiles) await openGrants(page);
    else await page.locator(".rail-who-name").getByText("New agent", { exact: true }).waitFor();
    await pickAgent(page, worker.agent_id);
    await page.locator(".rail-who-name").getByText(workerFace.title, { exact: true }).waitFor();
    await returnThroughSettings(page);
    await expectRailFace(page, workerFace);
  }, { width: 1400, height: 800 });
}, 30_000);

it("restores the worker on Forward after leaving the new-agent chooser", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: linkedFiles, snapshots: [[scope(pin), [pinGrant]]] });
    // The chooser and a pick each take the place of the entry they stand on,
    // so it is the grants that leave the first conversation to go Back to.
    await openGrants(page);
    await followNewAgentLink(page);
    await pickAgent(page, worker.agent_id);
    await page.locator(".rail-who-name").getByText(workerFace.title, { exact: true }).waitFor();
    await page.evaluate(() => history.back());
    await expectRailFace(page, coordinatorFace);
    await page.evaluate(() => history.forward());
    await expectRailFace(page, workerFace);
  }, { width: 1400, height: 800 });
}, 30_000);

it("replaces the chooser URL with the worker created by the form", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: linkedFiles, snapshots: [[scope(pin), [pinGrant]]] });
    await greetWithHeldInventory(page);
    await followNewAgentLink(page);
    await page.locator('.rail-harness-picker [data-provider="codex"]').click();
    await page.locator("[data-new-agent-name]").fill("Created worker");
    await page.locator(".thread-composer textarea").fill("Test the worker");
    await page.locator(".composer-send").click();
    await page.waitForFunction(() => window.__flowCalls.some(call =>
      call.method === "thread.post" && call.params.agent_id === "project-created"));
    const created = { title: "Created worker", agent: "project-created" };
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
  ["the Agents overview", linkedFiles, "overview"],
  ["a direct new-agent link", newAgentFiles, null],
  ["a grants panel that was closed", linkedFiles, "grants"],
  ["a plain agent link", linkedFiles, null],
])("keeps a worker chosen inside Settings after entering from %s", async (_start, hash, preparation) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash, snapshots: [[scope(pin), [pinGrant]]] });
    if (preparation === "grants") {
      await trigger(page).click();
      await byId(page, pinGrant.secret_id).waitFor();
      await panel(page).getByRole("button", { name: "Back to chat" }).click();
      await trigger(page).waitFor();
    } else if (preparation) await openFlowOverview(page);

    await enterSettings(page);
    await pickAgent(page, worker.agent_id);
    await page.locator(".rail-who-name").getByText(workerFace.title, { exact: true }).waitFor();
    await leaveSettings(page);
    await expectRailFace(page, workerFace);
  }, { width: 1400, height: 800 });
}, 30_000);

it.each([
  ["the new agent form", followNewAgentLink, newAgentFace],
  ["the Agents overview", openFlowOverview, overviewFace],
])("keeps %s chosen inside Settings when returning to Files", async (_name, choose, face) => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: linkedFiles });
    await enterSettings(page);
    await choose(page);
    await expectRailFace(page, face);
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
    await expectRailFace(page, { title: "Settings worker", agent: "project-created" });
  }, { width: 1400, height: 800 });
}, 30_000);

it.each([false, true])("keeps the grants state chosen inside Settings (closed %s)", async close => {
  await session.withPage(async ({ page, basePath }) => {
    await openFixture(page, basePath, { hash: newAgentFiles, snapshots: [[scope(pin), [pinGrant]]] });
    await enterSettings(page);
    await pickAgent(page, pin.agent_id);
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
    await pickAgent(page, worker.agent_id);
    await expectRailFace(page, workerFace);
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("link", { name: "Sources", exact: true }).click();
    await page.getByRole("heading", { name: "Sources", level: 1 }).waitFor();
    await expectRailFace(page, workerFace);
    await openFlowOverview(page);
    const overview = overviewFace;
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
