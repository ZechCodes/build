import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { LAYOUT_DEVICE, LAYOUT_ROWS, disposeInboxLayout, inboxLayoutModules, mountInboxLayout, showInboxLayoutFace } from "./inboxLayoutSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(inboxLayoutModules)] }); });
afterAll(async () => { await session?.close(); });

const rowFor = (page, key) => page.locator(`#inbox-list .inbox-entry[data-key="${key}"]`);
const blockFor = (page) => page.locator(`.inbox-project[data-project="${LAYOUT_DEVICE}/live-project"]`);

async function measureRow(row) {
  await row.scrollIntoViewIfNeeded();
  return row.evaluate((element) => {
    const box = (node) => {
      if (!node) return null;
      const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
      return { left, right, top, bottom, width, height, centerY: top + height / 2 };
    };
    const project = element.querySelector(".inbox-project-line");
    const name = element.querySelector(".inbox-name");
    const facts = element.querySelector(".inbox-facts");
    return { project: box(project), name: box(name), facts: box(facts), titleBox: box(element.querySelector(".stitle")),
      dot: box(element.querySelector(".inbox-status-dot")), floatingFacts: facts?.classList.contains("inbox-facts-float"), row: box(element),
      title: element.querySelector(".stitle")?.textContent, projectText: project?.textContent.trim(),
      factsText: facts?.textContent.trim(), projectInName: Boolean(name?.querySelector(".inbox-tag")),
      recent: Boolean(element.closest(".inbox-recent")) };
  });
}

/** Open every grouped Inbox section the reader has not opened yet. */
async function expandInboxGroups(page) {
  const headings = page.locator('#inbox-list [data-inbox-group]:visible > button[aria-expanded="false"]');
  while (await headings.count()) await headings.first().click();
}

const LEGACY_ROWS = LAYOUT_ROWS.filter((entry) => !entry.key.startsWith("tracker_task:"));
const TASK_ROWS = LAYOUT_ROWS.filter((entry) => entry.key.startsWith("tracker_task:"));

for (const width of [1280, 390]) {
  it(`leaves workspace and project rows to Projects and lists each watched task once on the Inbox at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountInboxLayout(page, basePath);
      await showInboxLayoutFace(page, "inbox");
      await expandInboxGroups(page);
      expect(await page.locator("#inbox-list .inbox-entry, #inbox-list .inbox-project").count()).toBe(0);
      for (const entry of LEGACY_ROWS) {
        expect(await page.locator(`#inbox-list [data-key="${entry.key}"]`).count(), entry.key).toBe(0);
      }
      for (const entry of TASK_ROWS) {
        const row = page.locator(`#inbox-list .conversation-row[data-kind="task"][data-key="${entry.key}"]`);
        expect(await row.count(), entry.key).toBe(1);
        expect(await row.locator(".conversation-context").textContent(), entry.key).toContain(entry.project);
        const box = await row.boundingBox();
        expect(box.width, entry.key).toBeGreaterThan(0);
      }
      await disposeInboxLayout(page);
    }, { width, height: 960, hasTouch: width === 390 });
  }, 30_000);

  it(`includes an ordinary project row in its block and keeps headings keyboard disclosures at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountInboxLayout(page, basePath);
      await showInboxLayoutFace(page, "projects");
      for (const entry of LAYOUT_ROWS) {
        const row = rowFor(page, entry.key);
        expect(await row.count(), entry.key).toBe(1);
        expect(await row.locator(".inbox-project-line, .inbox-tag").count(), entry.key).toBe(0);
        expect(await row.locator(".stitle").textContent(), entry.key).toBe(entry.name);
        expect(await row.evaluate((element) => Boolean(element.closest(".inbox-recent"))), entry.key).toBe(entry.recent);
        if (entry.recent && !entry.key.startsWith("tracker_task:")) {
          const compact = await measureRow(row);
          expect(compact.floatingFacts, entry.key).toBe(true);
          expect(Math.abs(compact.facts.centerY - compact.name.centerY), entry.key).toBeLessThanOrEqual(1);
          expect(compact.facts.left, entry.key).toBeGreaterThanOrEqual(compact.titleBox.right);
          expect(Math.abs(compact.dot.centerY - compact.name.centerY), entry.key).toBeLessThanOrEqual(1);
        }
        if (entry.key.startsWith("workspace:")) {
          expect(await row.locator("[data-workspace-done]").count(), entry.key).toBe(entry.recent ? 0 : 1);
        }
      }
      const own = rowFor(page, `project-agent:${LAYOUT_DEVICE}/live-project`);
      const measured = await measureRow(own);
      expect(measured.factsText).toMatch(/0 running$/);
      expect(measured.facts.top).toBeGreaterThanOrEqual(measured.name.bottom);
      expect(await own.locator("button").count()).toBe(0);

      const heading = blockFor(page).locator(".inbox-project-name");
      expect(await heading.getAttribute("data-project-fold")).toBe(`${LAYOUT_DEVICE}/live-project`);
      expect(await heading.getAttribute("data-project-open")).toBeNull();
      await page.evaluate(() => {
        window.__inboxLayoutRoute = JSON.stringify(window.__layoutModules.app.App.route);
        window.__inboxLayoutSeen = window.__inboxLayoutCalls.filter((call) => call.method === "entity.seen").length;
      });
      await heading.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector('.inbox-project[data-project$="/live-project"]')
        ?.classList.contains("inbox-folded"));
      expect(await heading.getAttribute("aria-expanded")).toBe("false");
      expect(await own.isVisible()).toBe(false);
      await page.keyboard.press("Space");
      await page.waitForFunction(() => !document.querySelector('.inbox-project[data-project$="/live-project"]')
        ?.classList.contains("inbox-folded"));
      expect(await heading.getAttribute("aria-expanded")).toBe("true");
      expect(await own.isVisible()).toBe(true);
      expect(await page.evaluate(() => JSON.stringify(window.__layoutModules.app.App.route) === window.__inboxLayoutRoute)).toBe(true);
      expect(await page.evaluate(() => window.__inboxLayoutCalls.filter((call) => call.method === "entity.seen").length))
        .toBe(await page.evaluate(() => window.__inboxLayoutSeen));
      expect(await page.evaluate(() => document.activeElement?.classList.contains("inbox-project-name"))).toBe(true);
      await disposeInboxLayout(page);
    }, { width, height: 960, hasTouch: width === 390 });
  }, 30_000);

  it(`keeps known and unknown captures on Projects only, unlabelled under their blocks, at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountInboxLayout(page, basePath, { captures: true });
      for (const face of ["inbox", "projects"]) {
        await showInboxLayoutFace(page, face);
        if (face === "inbox") await expandInboxGroups(page);
        for (const known of [false, true]) for (const quiet of [false, true]) {
          const key = `capture:layout-${known ? "known" : "unknown"}-${quiet ? "quiet" : "live"}`;
          if (face === "inbox") {
            expect(await page.locator(`#inbox-list [data-key="${key}"]`).count(), key).toBe(0);
            continue;
          }
          const row = rowFor(page, key);
          expect(await row.locator(".inbox-project-line").count(), key).toBe(0);
          expect(await row.locator("[data-capture-reroute]").count(), key).toBe(1);
        }
      }
      await disposeInboxLayout(page);
    }, { width, height: 960, hasTouch: width === 390 });
  }, 30_000);
}

it("preserves workspace, task and project row nodes across a live cached reorder in projects", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountInboxLayout(page, basePath);
    await showInboxLayoutFace(page, "projects");
    const key = `workspace:${LAYOUT_DEVICE}/live-workspace`;
    await page.evaluate(async ({ key, deviceId }) => {
      window.__inboxLayoutNodes = [...document.querySelectorAll("#inbox-list .inbox-entry")]
        .map((row) => [row.dataset.key, row]);
      const address = { deviceId, entityId: "", kind: "workspaces" };
      const { value: rows } = await window.__layoutModules.cache.readCached(address);
      await window.__layoutModules.cache.writeCached(address, rows.map((row) =>
        `workspace:${row.workspaceKey}` === key ? { ...row, session_started_ms: Date.now(), last_activity_ms: Date.now() } : row));
    }, { key, deviceId: LAYOUT_DEVICE });
    const container = `.inbox-project[data-project="${LAYOUT_DEVICE}/live-project"] .inbox-project-rows`;
    await page.waitForFunction(({ container, key }) => [...document.querySelector(container).children]
      .filter((row) => row.matches(".inbox-entry")).at(-1)?.dataset.key === key, { container, key });
    expect(await page.evaluate(() => window.__inboxLayoutNodes.length)).toBeGreaterThanOrEqual(LAYOUT_ROWS.length);
    expect(await page.evaluate(() => window.__inboxLayoutNodes.every(([key, node]) =>
      [...document.querySelectorAll("#inbox-list .inbox-entry")].find((row) => row.dataset.key === key) === node))).toBe(true);
    await disposeInboxLayout(page);
  }, { width: 1280, height: 960 });
}, 30_000);

for (const width of [1280,390]) for (const theme of ["light","dark"]) {
  it(`keeps environment badge letters out of project heads and the grouped Inbox at ${width}px in ${theme}`, async () => {
    await session.withPage(async ({page,basePath}) => {
      await mountInboxLayout(page,basePath,{environments:true,theme});
      await showInboxLayoutFace(page,"projects");
      const label = blockFor(page).locator('.inbox-project-name');
      await label.locator('.identity-badge').waitFor({state:'attached'});
      expect((await label.textContent()).trim()).toBe('Shared › Build');
      const painted = await label.locator('.identity-badge').evaluate(badge => {
        const rect=badge.getBoundingClientRect();
        return {text:badge.textContent,size:[rect.width,rect.height],hidden:badge.getAttribute('aria-hidden'),
          glyph:getComputedStyle(badge.querySelector('.identity-letters'),'::before').content};
      });
      expect(painted).toEqual({text:'',size:[16,16],hidden:'true',glyph:'"BU"'});
      expect(await label.ariaSnapshot()).toContain('button "Fold Build"');
      await captureLayout(page,`inbox-badges-projects-${width}-${theme}.png`);
      await showInboxLayoutFace(page,"inbox");
      await expandInboxGroups(page);
      expect(await page.locator('#inbox-list .conversation-row').count()).toBeGreaterThan(0);
      expect(await page.locator('#inbox-list .identity-badge, #inbox-list .inbox-project-line').count()).toBe(0);
      await captureLayout(page,`inbox-badges-inbox-${width}-${theme}.png`);
      await disposeInboxLayout(page);
    },{width,height:960,hasTouch:width<900});
  },30_000);
}
