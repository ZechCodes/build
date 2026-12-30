// Review evidence only; circles and the 84px reservation are synthetic.
// Run with the project's pinned Node, from spa/:
// node test/browser/captureWindowControlsMotion.mjs /tmp/635-motion-before before
import { groupInboxBy } from "./inboxGrouping.mjs";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { mountWindowControls } from "./windowControlsSeed.mjs";

const output = resolve(process.argv[2] || "/tmp/635-motion");
const label = process.argv[3] || "motion";
const evidence = {
  label, capturedAt: new Date().toISOString(), nodeVersion: process.version, nodePath: process.execPath,
  viewport: { width: 1280, height: 800 },
  motion: "no-preference", activation: "mounted layout menu HTMLElement.click() handlers",
  simulation: { reservation: 84, lightLeft: 12, lightTop: 16, lightSize: 12, lightGap: 8 },
  cssSha256: createHash("sha256").update(await readFile(new URL("../../src/styles/window-controls.css", import.meta.url))).digest("hex"),
  captures: [], scenarios: [],
};

async function beginScenario(page, name, clicks = []) {
  await page.evaluate(({ name, clicks }) => {
    window.__motionCaptureObserver?.disconnect();
    const state = { name, started: performance.now(), clicks: [], classChanges: [] };
    window.__motionCapture = state;
    window.__motionCaptureObserver = new MutationObserver(() => {
      state.classChanges.push({ elapsed: performance.now() - state.started, classes: document.body.className });
    });
    window.__motionCaptureObserver.observe(document.body, { attributes: true, attributeFilter: ["class", "data-layout"] });
    for (const offset of clicks) setTimeout(() => {
      const layoutBefore = document.body.dataset.layout;
      state.clicks.push({ planned: offset, elapsed: performance.now() - state.started, layoutBefore });
      // The production menu and its handlers, never the controller directly.
      // Workspace puts the panel away, so its opener is pressed to reach the menu.
      if (layoutBefore === "workspace" && !document.body.classList.contains("panel-open")) document.querySelector("#inbox-open").click();
      document.querySelector("#inbox-header [data-layout-menu]").click();
      document.querySelector(`.layout-menu [data-layout-choice="${layoutBefore === "one" ? "workspace" : "one"}"]`).click();
    }, offset);
  }, { name, clicks });
}

function measure(page) {
  return page.evaluate(() => {
    const rect = (selector) => {
      const { x, y, width, height, right, bottom } = document.querySelector(selector).getBoundingClientRect();
      return { x, y, width, height, right, bottom };
    };
    const head = getComputedStyle(document.querySelector("#inbox-header"));
    const button = getComputedStyle(document.querySelector("#inbox-add button"));
    const title = document.querySelector(".inbox-title");
    const range = document.createRange();
    range.selectNodeContents(title);
    return {
      elapsed: performance.now() - window.__motionCapture.started,
      classes: document.body.className, layout: document.body.dataset.layout,
      panel: rect("#side-panel"), rail: rect("#inbox-rail"), head: rect("#inbox-header"), creation: rect("#inbox-add button"),
      headerPadding: [head.paddingTop, head.paddingRight, head.paddingBottom, head.paddingLeft],
      creationGap: button.gap, creationPadding: [button.paddingLeft, button.paddingRight],
      grouping: rect("#inbox-header .inbox-view-toggle"), label: title.textContent, heading: rect("#inbox-header .inbox-title"),
      labelLines: range.getClientRects().length, labelWhiteSpace: getComputedStyle(title).whiteSpace,
      toolbarPadding: getComputedStyle(document.querySelector(".toolbar")).paddingLeft,
    };
  });
}

async function captureAt(page, name, elapsed = 0) {
  await page.evaluate((elapsed) => new Promise((done) => {
    setTimeout(done, Math.max(0, elapsed - (performance.now() - window.__motionCapture.started)));
  }), elapsed);
  const path = join(output, `${label}-${name}.png`);
  const before = await measure(page);
  await page.screenshot({ path, animations: "allow" });
  evidence.captures.push({ name, path, plannedElapsed: elapsed, before, after: await measure(page) });
}

await mkdir(output, { recursive: true });
const session = await openLayoutSession({ plugins: [navigationAppShim] });
try {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await mountWindowControls(page, basePath, { layout: "one", lights: true });
    await groupInboxBy(page, "projects");
    await page.mouse.move(1279, 799);
    await page.waitForTimeout(300);
    await beginScenario(page, "to-workspace");
    await captureAt(page, "to-workspace-before-click");
    await beginScenario(page, "to-workspace", [0]);
    await captureAt(page, "to-workspace-early", 60);
    await captureAt(page, "to-workspace-late", 150);
    await captureAt(page, "to-workspace-settled", 600);
    evidence.scenarios.push(await page.evaluate(() => window.__motionCapture));
    await beginScenario(page, "rapid-dock-float-dock");
    await captureAt(page, "rapid-before-click");
    await beginScenario(page, "rapid-dock-float-dock", [0, 60, 120]);
    await captureAt(page, "rapid-middle-float", 90);
    await captureAt(page, "rapid-reversal", 160);
    await captureAt(page, "rapid-moving", 240);
    await captureAt(page, "rapid-settled", 700);
    evidence.scenarios.push(await page.evaluate(() => window.__motionCapture));
  }, evidence.viewport);
} finally {
  await session.close();
  await writeFile(join(output, `${label}-measurements.json`), `${JSON.stringify(evidence, null, 2)}\n`);
  const rows = evidence.captures.map(({ name, before, after }) =>
    `${name}: ${before.elapsed.toFixed(1)}–${after.elapsed.toFixed(1)}ms, head=${before.head.height}px, top=${before.head.y.toFixed(1)}px, padding=${before.headerPadding.join(" ")}, action gap=${before.creationGap}, label lines=${before.labelLines}, layout=${before.layout}`);
  await writeFile(join(output, `${label}-measurements.txt`), [
    `Synthetic native controls; production shell and mounted layout menu; ${evidence.motion} motion.`,
    `Node: ${evidence.nodeVersion} (${evidence.nodePath})`,
    `CSS SHA-256: ${evidence.cssSha256}`, ...rows, "",
  ].join("\n"));
}
console.log(output);
