import assert from "node:assert/strict";
import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { mountProjectLineageInbox, stopProjectLineageChild } from "./inboxProjectLineageSeed.mjs";
import { spawnedProjectAliasFixture } from "../inboxProjectLineageFixture.js";

let session;
beforeAll(async () => { session = await openLayoutSession(); }, 30_000);
afterAll(async () => { await session?.close(); });

it("projects keeps one watched chat while the agent rail tracks running children", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectLineageInbox(page, basePath);
    // Capture before asserting so a failing regression preserves the actual row.
    await captureLayout(page, "inbox-project-lineage.png");
    const row = page.locator(".conversation-row[data-kind=chat]");
    assert.equal(await page.locator("#agent-rail .floating-pill-count").textContent(), "3");
    assert.equal(await row.locator(".conversation-name").textContent(), "Project agent");
    assert.equal(await row.count(), 1);
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const { project, roster, pin } = window.__projectLineageFixture;
      await cache.writeCached({ deviceId: project.deviceId, entityId: project.entity_id, kind: "project-agents" }, {
        ...roster, agents: [{ ...pin, name: "Review the inbox fix" }],
      });
    });
    await row.getByText("Review the inbox fix", { exact: true }).waitFor();
    await stopProjectLineageChild(page, 0);
    await expect.poll(() => page.locator("#agent-rail .floating-pill-count").textContent()).toBe("2");
    await stopProjectLineageChild(page, 1);
    await stopProjectLineageChild(page, 2);
    // A finished category keeps its place for a moment, at nothing running.
    await expect.poll(() => page.locator("#agent-rail .floating-pill-count").textContent()).toBe("0");
    assert.equal(await row.count(), 1);
    await captureLayout(page, "inbox-project-lineage-idle.png");
  }, { width: 1320, height: 720 });
}, 30_000);

for (const repeated of [false, true]) it(`lists a spawned canonical worker once in the browser Agents tab (exact repeat: ${repeated})`, async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectLineageInbox(page, basePath, { fixture: spawnedProjectAliasFixture(repeated) });
    expect.soft(await page.locator(".conversation-row[data-kind=chat]").count()).toBe(1);
    expect.soft(await page.locator("#agent-rail .floating-pill-count").textContent()).toBe("1");
    await page.locator("#agent-rail .floating-pill").click();
    await page.locator(".surface-build-agents .surface-row").first().waitFor();
    expect(await page.locator(".surface-build-agents .surface-row").count()).toBe(1);
    await captureLayout(page, `inbox-project-lineage-alias-${repeated}.png`);
  }, { width: 1320, height: 720 });
}, 30_000);
