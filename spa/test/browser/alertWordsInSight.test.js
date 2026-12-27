// An alert counts as seen only while its own words are in sight, not the title,
// label or buttons beside them (#2023). Only a real layout can tell those apart.
import { afterAll, beforeAll, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = { drawn: "src/core/alertsDrawn.js", alerts: "src/core/alertCache.js", store: "src/core/alertStore.js",
  needsYou: "src/core/needsYouAlerts.js", card: "src/core/alertCard.js", support: "src/core/taskSubtaskSupport.js",
  subtasks: "src/core/taskSubtasksPage.js" };
const DEVICE = "device", PROJECT = "Build";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(() => session?.close());

/** A page that holds `alert`, with an empty `#pane` to draw it in. */
const withAlert = (alert, check) => session.withPage(async ({ page, basePath }) => {
  await mountLayout(page, '<main id="pane"></main>', { basePath,
    styles: `@import url("${basePath}src/styles/tasks.css"); body{display:block} #pane{box-sizing:border-box;width:360px;padding:0;overflow:auto}` });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ alert, DEVICE }) => {
    const { alerts, store, support } = window.__layoutModules;
    await alerts.rememberAlertSupport(DEVICE, { alerts: { v1: true } });
    await alerts.writeOpenAlerts(DEVICE, { alerts: [alert], revision: 1 });
    await support.rememberSubtaskSupport(DEVICE, { tasks: { subtasks: true, listSubtasks: true } });
    await store.loadAlerts([DEVICE]);
  }, { alert, DEVICE });
  await check(page);
}, { width: 390, height: 844 });

const drawn = (page) => page.evaluate(() => [...window.__layoutModules.drawn.alertsDrawnIn(document.querySelector("#pane"))]);
const boxOf = (page, selector) => page.locator(selector).boundingBox();
const resize = (page, size) => page.locator("#pane").evaluate((pane, next) => Object.assign(pane.style, next), size);

const onChild = (fields) => alertOf({ source: { kind: "task", task_id: "child", number: 12, comment_id: "tc-1" }, title: "Move the billing tables",
  place: { project_id: PROJECT, task_ids: ["child", "parent"] }, ...fields });
const detached = (fields) => alertOf({ place: { project_id: PROJECT }, title: "Release helper", detached: { body: "Which release?" }, ...fields });

it.each([["that leads to its task", onChild], ["whose thread is gone", detached]])(
  "leaves out a Needs you row %s while only its title is in sight", async (_, raised) => {
    const alert = raised({ text: "Which release should this target?" });
    await withAlert(alert, async (page) => {
      await page.evaluate(({ DEVICE, PROJECT }) => {
        const { createNeedsYouRows, needsYouAlerts } = window.__layoutModules.needsYou;
        const list = document.querySelector("#pane").appendChild(document.createElement("ul"));
        createNeedsYouRows({ deviceId: DEVICE, nameOf: () => null }).paint(list, needsYouAlerts(DEVICE, { projectId: PROJECT }));
      }, { DEVICE, PROJECT });
      expect(await drawn(page)).toEqual([alert.id]);
      const [pane, title, words] = [await boxOf(page, "#pane"), await boxOf(page, ".task-dashboard-title"), await boxOf(page, ".task-dashboard-detail")];
      expect(words.y).toBeGreaterThanOrEqual(title.y + title.height);
      await resize(page, { height: `${Math.floor(words.y - pane.y)}px` });
      expect(await drawn(page)).toEqual([]);
      await resize(page, { height: `${Math.ceil(words.y - pane.y) + 6}px` });
      expect(await drawn(page)).toEqual([alert.id]);
    });
  }, 40_000);

it("leaves out a card whose words are scrolled away above its choices", async () => {
  const alert = detached({ selection: "single", options: Array.from({ length: 12 }, (_, index) => ({ id: `o-${index}`, label: `Release number ${index} of this month` })) });
  await withAlert(alert, async (page) => {
    await page.evaluate(({ alert, DEVICE }) => {
      const host = document.querySelector("#pane").appendChild(document.createElement("div"));
      host.style.height = "180px";
      window.__layoutModules.card.mountAlertCard(host, { deviceId: DEVICE }).show(alert);
    }, { alert, DEVICE });
    expect(await drawn(page)).toEqual([alert.id]);
    const scrollTo = (end) => page.locator("[data-alert-body]").evaluate((body, toEnd) => { body.scrollTop = toEnd ? body.scrollHeight : 0; }, end);
    await scrollTo(true);
    const [body, words] = [await boxOf(page, "[data-alert-body]"), await boxOf(page, "[data-alert-text]")];
    expect(words.y + words.height).toBeLessThanOrEqual(body.y);
    expect(await drawn(page)).toEqual([]);
    await scrollTo(false);
    expect(await drawn(page)).toEqual([alert.id]);
  });
}, 40_000);

it("counts a sub-task's question in its parent's strip, but not its label alone", async () => {
  const alert = onChild({ text: "Which tables should move first?" });
  await withAlert(alert, async (page) => {
    await page.evaluate(async ({ DEVICE, PROJECT }) => {
      const host = document.querySelector("#pane").appendChild(document.createElement("section"));
      const strip = window.__layoutModules.subtasks.mountTaskSubtasks(host, { deviceId: DEVICE, projectId: PROJECT, taskId: "parent",
        call: () => new Promise(() => {}) });
      await strip.ready;
    }, { DEVICE, PROJECT });
    const reason = page.locator("[data-subtask-strip-asks] .subtask-ask-reason");
    expect(await reason.textContent()).toBe("Question · Which tables should move first?");
    expect(await drawn(page)).toEqual([alert.id]);
    // The strip gives the reason one line of up to half its width, which here ends in the label.
    await resize(page, { width: "90px" });
    expect((await reason.boundingBox()).width).toBeGreaterThan(10);
    expect(await drawn(page)).toEqual([]);
  });
}, 40_000);
