import { expect, it } from "vitest";
// Digests recorded from the native subagent tests with stable IDs and dates.
// The settled view combines the single child's success and a lifecycle failure.
import wire from "../fixtures/openCodeSubagentActivity.json";
import { useLayoutSession } from "./layoutHarness.mjs";
import {
  mountSidePanel, openInboxChat, SIDE_PANEL_AGENTS, SIDE_PANEL_DEVICE, sidePanelModuleGroups,
} from "./sidePanelSeed.mjs";

const runtimeModule = { runtime: "src/core/scopedDeviceRuntime.js" };
const session = await useLayoutSession([], sidePanelModuleGroups(runtimeModule));
const agentId = SIDE_PANEL_AGENTS[0];
const childStartedAt = 1798540295000;

/** Set the durable roster choice before applying the bridge's runtime updates. */
const seedParent = (page) => page.evaluate(async ({ deviceId, agentId }) => {
  const { cache } = window.__layoutModules;
  const address = { deviceId, entityId: "panel-project-run", kind: "row" };
  const { value: row } = await cache.readCached(address);
  const agents = row.agents.map((agent) => agent.id === agentId ? { ...agent, provider: "opencode" } : agent);
  await cache.writeCached(address, { ...row, agents });
}, { deviceId: SIDE_PANEL_DEVICE, agentId });

/** Apply a detail digest the same way the device's live runtime reads do. */
const publish = (page, digest) => page.evaluate(({ deviceId, agentId, digest }) =>
  window.__layoutModules.runtime.enrichDeviceRuntimeState(deviceId, "panel-project-run", {
    agents: [{ ...digest, id: agentId }],
  }, () => true), { deviceId: SIDE_PANEL_DEVICE, agentId, digest });

it("shows OpenCode sub-agents while their parent waits and keeps their finished outcomes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.clock.setFixedTime(new Date(childStartedAt + 2000));
    await mountSidePanel(page, basePath, { modules: runtimeModule, motion: "reduce" });
    await seedParent(page);
    await publish(page, wire.compact);
    await openInboxChat(page, agentId);

    const runtime = page.locator("#rail-runtime");
    await expect.poll(() => runtime.getAttribute("data-work-mode")).toBe("background");
    expect(wire.compact.turn_open).toBe(false);
    expect(wire.compact.surface_activity.agents_running).toBe(1);

    await publish(page, wire.running);
    const pill = page.getByRole("button", { name: "Agents, 1", exact: true });
    await pill.waitFor({ timeout: 5000 });
    await pill.tap();

    const group = page.locator('[data-group="subagents"]');
    const running = group.locator(".surface-running .surface-agent");
    await running.waitFor({ timeout: 5000 });
    expect(await running.locator(".surface-row-label").innerText()).toBe("general");
    await running.getByRole("img", { name: "Running", exact: true }).waitFor();
    const clock = running.locator(".surface-row-clock");
    expect(await clock.getAttribute("data-running-since")).toBe(String(childStartedAt));
    expect(await clock.innerText()).toBe("0:02");
    await page.clock.setFixedTime(new Date(childStartedAt + 9000));
    await expect.poll(() => clock.innerText(), { timeout: 5000 }).toBe("0:09");
    expect(await running.locator(".surface-row-head-model").innerText()).toBe("Luna");
    await running.locator("summary").tap();
    expect(await running.getByText("Inspect fixture project", { exact: true }).innerText()).toBe("Inspect fixture project");
    expect(await running.locator(".surface-agent-fact dd.surface-row-model").innerText()).toBe("fixture/gpt-6-luna");

    await publish(page, wire.settled);
    await expect.poll(() => runtime.isVisible()).toBe(false);
    await expect.poll(() => running.count()).toBe(0);
    // The reader opened the running row, so history opens when it moves there.
    await group.locator(".surface-completed[open]").waitFor({ timeout: 5000 });
    const completed = group.locator(".surface-completed-rows .surface-agent");
    const done = completed.filter({ has: page.getByRole("img", { name: "Done", exact: true }) });
    const failed = completed.filter({ has: page.getByRole("img", { name: "Failed", exact: true }) });
    await done.getByRole("img", { name: "Done", exact: true }).waitFor({ timeout: 5000 });
    await failed.getByRole("img", { name: "Failed", exact: true }).waitFor({ timeout: 5000 });
    // Both native fixture calls settled in under one second.
    expect(await done.locator(".surface-row-clock").innerText()).toBe("0:00");
    expect(await failed.locator(".surface-row-clock").innerText()).toBe("0:00");
    expect(await done.locator(".surface-row-clock").getAttribute("data-running-since")).toBeNull();
    expect(await failed.locator(".surface-row-clock").getAttribute("data-running-since")).toBeNull();
    expect(await done.locator(".surface-agent-fact", { hasText: "Tokens" }).locator("dd").innerText()).toBe("18");
  }, { width: 390, height: 844, hasTouch: true });
}, 60_000);
