import { expect, it } from "vitest";
import reviewFixture from "../../../fixtures/api/v1/tasks.review.get.json";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const modules = {
  ...projectFlowModules, toolbar: "src/core/toolbar.js", devices: "src/devices.js",
  tracker: "src/core/trackerCache.js", reviews: "src/core/taskReviewCache.js", reviewSupport: "src/core/taskReviewSupport.js",
  split: "src/core/splitButton.js",
};
const session = await useLayoutSession([deviceShim, flowTerminalShim], chatOverviewModuleGroups(modules).map(Object.values));
const longDevice = "Goblin remote development machine with a very long display name";
const longProject = "Build project for the application with a very long display name";
const branch = "fix/chip";

async function seedProjectChildren({ review, branch }) {
  const { app, cache, devices, feed, merge, tracker, reviews, reviewSupport, toolbar } = window.__layoutModules;
  const scope = { deviceId: "flow-device", projectId: "p", taskId: "task-1" };
  const task = { id: "project-task", project_id: scope.projectId, title: "Keep machine identity on every project page",
    number: 1884, status: "in_progress", state: "open", created_at: "2026-10-02T16:00:00Z" };
  for (const device of app.App.devices) {
    const { id: deviceId } = device;
    const projects = { deviceId, entityId: "", kind: "projects" };
    const { value: records } = await cache.readCached(projects);
    await cache.writeCached(projects, [
      { ...records[0], name: "Build", environment_id: "main-env" },
      merge.stampProject({ id: "docs", name: "Docs", environment_id: "main-env" }, deviceId),
    ]);
    await cache.writeCached({ deviceId, entityId: "", kind: "environment-support" }, { list: true });
    await cache.writeCached({ deviceId, entityId: "", kind: "environments" }, [
      { environment_id: "main-env", name: "Development", project_ids: ["p", "docs"] },
    ]);
  }
  await devices.cacheRenamedDevice(scope.deviceId, "Goblin");
  const reviewTask = { ...task, id: scope.taskId, title: "Review the machine label", number: 1887 };
  for (const entry of [task, reviewTask]) {
    await tracker.writeTaskRecord(scope.deviceId, scope.projectId, entry.id, tracker.taskRecord(entry, []));
  }
  await tracker.writeTasksRecord(scope.deviceId, scope.projectId, tracker.tasksRecord([task, reviewTask], []));
  await reviews.writeReviewRecord(scope, { ...review, workspace_id: "child" }, 1);
  await reviewSupport.rememberReviewSupport(scope.deviceId, { reviews: { get: true, diff: true, snapshot: true } });
  const checkout = { deviceId: scope.deviceId, entityId: "branch-run" };
  await cache.writeCached({ ...checkout, kind: "row" }, {
    kind: "branch", entity_id: "branch-run", run_id: "branch-run", project_id: "p", branch, is_git: true, agents: [],
  });
  const status = window.__flowDevices[scope.deviceId].statuses.get("code");
  await cache.writeCached({ ...checkout, kind: "status" }, { ...status, branch });
  await cache.writeCached({ ...checkout, kind: "log" }, { commits: [] });
  await feed.startFeed();
  await toolbar.initToolbar();
}

function navigateToChild({ name, details }) {
  const { app, router } = window.__layoutModules;
  const hash = router.hashFromRoute({ deviceId: "flow-device", projectId: "p", name, ...details });
  history.replaceState(null, "", hash);
  app.App.route = router.routeFromHash(hash);
  return app.render();
}

function childHeaderLayout(bar, nameSelector) {
  const chip = bar.querySelector(".chat-head-device");
  const name = bar.querySelector(nameSelector);
  const box = bar.getBoundingClientRect();
  // On a phone an open workspace reduces its project to an icon, chip included.
  const chipShown = chip.getClientRects().length > 0;
  const labels = chipShown ? [chip, name] : [name];
  return {
    chipShown,
    oneRow: box.height === 44,
    labelsFit: labels.every(label => {
      if (!label) return false;
      const bounds = label.getBoundingClientRect();
      return bounds.left >= box.left && bounds.right <= box.right && bounds.width >= 40 &&
        bounds.top >= box.top && bounds.bottom <= box.bottom;
    }),
    chipFits: chip?.scrollWidth <= chip?.clientWidth,
  };
}

const children = [
  { label: "task", name: "trackerTask", details: { taskId: "project-task" }, body: ".task-page-head", selector: ".tb-sel .tb-name" },
  { label: "review", name: "trackerTask", details: { taskId: "task-1", review: { revision: 1, mode: "all" } },
    body: ".task-review-header", selector: ".tb-sel .tb-name" },
  { label: "workspace", name: "workspace", details: { workspaceId: "child", tab: "changes" }, body: "#tabbody", selector: ".tb-workspace-link .tb-name" },
  { label: "branch", name: "branch", details: { branch, tab: "changes" }, body: "#tabbody .csbox", selector: ".tb-leaf .tb-name" },
];

it.each([1280, 375])("names the machine on each project child with environments enabled at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false });
    await page.evaluate(seedProjectChildren, { review: reviewFixture.result.review, branch });
    const bar = page.locator("#toolbar .toolbar");
    const crumb = bar.locator("[data-project-return]");
    for (const child of children) {
      await page.evaluate(navigateToChild, child);
      await clearFlowPage(page);
      await page.locator(child.body).waitFor();
      expect(await crumb.locator(".tb-environment").textContent()).toBe("Development");
      expect(await crumb.locator(".tb-name").textContent()).toBe("Build");
      const chip = bar.locator(".chat-head-device");
      expect.soft(await chip.count(), child.label).toBe(1);
      expect.soft(await crumb.getAttribute("title"), child.label).toContain("Goblin");
      expect.soft(await crumb.getAttribute("aria-label"), child.label).toContain("Goblin");
      if (await chip.count()) {
        expect.soft(await chip.textContent(), child.label).toBe("Goblin");
        expect.soft(await bar.evaluate(childHeaderLayout, child.selector), child.label)
          .toEqual({ chipShown: width === 1280 || child.label !== "workspace", oneRow: true, labelsFit: true, chipFits: true });
      }
      await captureLayout(page, `project-machine-${child.label}-${width}.png`);
    }
  }, { width, height: width === 375 ? 812 : 800, hasTouch: width === 375 });
}, 40_000);

it("preserves workspace name space when the lock button is visible on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false });
    await page.evaluate(seedProjectChildren, { review: reviewFixture.result.review, branch });
    await page.evaluate(() => window.__layoutModules.cache.writeCached(
      { deviceId: "flow-device", entityId: "", kind: "workspace-lock-support" }, { setLocked: true },
    ));
    await page.evaluate(navigateToChild, { name: "workspace", details: { workspaceId: "child", tab: "changes" } });
    await clearFlowPage(page);
    const bar = page.locator("#toolbar .toolbar");
    await bar.locator("[data-workspace-lock]").waitFor();

    for (const width of [375, 390, 412, 430]) {
      await page.setViewportSize({ width, height: 844 });
      const layout = await bar.evaluate(element => {
        const chip = element.querySelector(".chat-head-device");
        const name = element.querySelector(".tb-workspace-link .tb-name");
        const shown = { nameWidth: name.clientWidth, chipVisible: chip.getClientRects().length > 0,
          barHeight: element.clientHeight };
        chip.hidden = true;
        const widthWithoutChip = name.clientWidth;
        chip.hidden = false;
        return { ...shown, widthWithoutChip };
      });
      await captureLayout(page, `project-machine-locked-${width}.png`);
      expect.soft(layout.nameWidth, `${width}px`).toBeGreaterThanOrEqual(layout.widthWithoutChip);
      expect.soft(layout, `${width}px`).toMatchObject({ chipVisible: false, barHeight: 44 });
      expect(await bar.locator(".tb-project").getAttribute("title")).toContain("Goblin");
      expect(await bar.locator(".tb-project").getAttribute("aria-label")).toContain("Goblin");
    }

    await page.setViewportSize({ width: 1280, height: 844 });
    expect(await bar.locator(".chat-head-device").isVisible()).toBe(true);
  }, { width: 430, height: 844, hasTouch: true });
}, 30_000);

function measureBranchHeader(bar) {
  const header = bar.getBoundingClientRect();
  const nodes = [...bar.querySelectorAll(".tb-project, .chat-head-device, .tb-leaf, .tb-sel, #tb-verb .splitbtn")];
  const bounds = nodes.filter(node => node.getClientRects().length).map(node => node.getBoundingClientRect());
  const [project, machine, leaf] = nodes;
  const agents = bar.querySelector('[data-select="agents"] .tb-name');
  const machineStyle = getComputedStyle(machine);
  const labelWidth = node => node.querySelector(".tb-name").clientWidth;
  return {
    height: header.height,
    project: labelWidth(project),
    machine: Math.max(0, machine.clientWidth - parseFloat(machineStyle.paddingLeft) - parseFloat(machineStyle.paddingRight)),
    branch: labelWidth(leaf),
    agentsFit: agents.clientWidth >= agents.scrollWidth,
    controlsFit: bounds.every((box, index) => box.left >= (bounds[index - 1]?.right ?? header.left)
      && box.right <= header.right && box.top >= header.top && box.bottom <= header.bottom),
    controlsReachable: [...bar.querySelectorAll(".tb-sel, #tb-verb .splitbtn button")].every(button => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }),
  };
}

it.each([390, 375])("keeps the project and branch names visible beside the split button and the navigation's menu at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    const branch = "build/navigation-evidence";
    await mountProjectFlow(page, basePath, { modules, greeting: false });
    await page.evaluate(seedProjectChildren, { review: reviewFixture.result.review, branch });
    await page.evaluate(navigateToChild, { name: "branch", details: { branch, tab: "changes" } });
    await clearFlowPage(page);
    await page.locator("#tabbody .csbox").waitFor();
    await page.evaluate(() => {
      const { split, toolbar } = window.__layoutModules;
      toolbar.setToolbarVerb(host => {
        if (host.querySelector(".splitbtn")) return;
        split.mountSplitButton(host, { options: [{ id: "done", label: "Done" }, { id: "keep", label: "Keep branch" }],
          variant: "mini", run() {} });
      });
    });
    const bar = page.locator("#toolbar .toolbar");
    await captureLayout(page, `project-branch-split-${width}.png`);
    const layout = await bar.evaluate(measureBranchHeader);
    expect(layout).toMatchObject({ height: 44, machine: 0, agentsFit: true, controlsFit: true, controlsReachable: true });
    expect(await bar.locator(".tb-project").getAttribute("aria-label")).toContain("Goblin");
    expect(layout.project, JSON.stringify(layout)).toBeGreaterThanOrEqual(24);
    expect(layout.branch, JSON.stringify(layout)).toBeGreaterThanOrEqual(45);

    if (width === 375) {
      await page.setViewportSize({ width: 320, height: 844 });
      const narrow = await bar.evaluate(measureBranchHeader);
      expect(narrow).toMatchObject({ height: 44, machine: 0, agentsFit: true, controlsFit: true, controlsReachable: true });
      expect(narrow.project).toBeGreaterThanOrEqual(24);
      expect(narrow.branch).toBeGreaterThanOrEqual(32);
      expect(await bar.locator(".tb-project").getAttribute("aria-label")).toContain("Goblin");
    }
  }, { width, height: 844, hasTouch: true });
}, 30_000);

function measureHeader(bar) {
  const chip = bar.querySelector(".chat-head-device");
  const project = bar.querySelector(".tb-project .tb-name");
  const control = bar.querySelector('[data-select="agents"]');
  const controlName = control.querySelector(".tb-name");
  const header = bar.getBoundingClientRect();
  const button = control.getBoundingClientRect();
  const chipBox = chip.getBoundingClientRect();
  const right = bar.querySelector(".tb-right");
  return {
    sameRow: Math.abs((chipBox.top + chipBox.bottom) - (button.top + button.bottom)) < 2,
    buttonFits: button.right <= header.right && button.left >= chipBox.right && controlName.scrollWidth <= controlName.clientWidth,
    buttonHit: control.contains(document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)),
    nameTruncates: project.scrollWidth > project.clientWidth && getComputedStyle(project).textOverflow === "ellipsis",
    chipTruncates: chip.scrollWidth > chip.clientWidth && getComputedStyle(chip).textOverflow === "ellipsis",
    chipShowsText: chip.clientWidth > 23,
    identityWidth: chip.parentElement.getBoundingClientRect().width,
    clearOfNavigation: button.right <= document.querySelector("#dir-rail").getBoundingClientRect().left,
    slotEmpty: right.querySelector("#tb-verb").childElementCount === 0,
  };
}

it.each([1280, 375])("keeps the machine and the controls in the project toolbar at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false });
    await page.evaluate(async () => {
      const { app, cache, devices, toolbar } = window.__layoutModules;
      await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices.map(device => ({ ...device, status: "offline" })));
      await devices.readCachedDevices();
      await window.__flowNavigate({ ...app.App.route, tab: "tasks", sourceId: undefined });
      await toolbar.initToolbar();
    });
    await clearFlowPage(page);
    const bar = page.locator("#toolbar .toolbar");
    const chip = bar.locator(".chat-head-device");
    await bar.waitFor();
    await page.locator("#project-pane").waitFor();
    await captureLayout(page, `project-machine-${width}.png`);
    expect(await chip.count()).toBe(1);
    expect(await chip.textContent()).toBe("Fixture computer");
    expect(await chip.getAttribute("title")).toBe("Device: Fixture computer");

    await page.evaluate(async ({ longDevice, longProject }) => {
      const { cache, devices } = window.__layoutModules;
      const address = { deviceId: "flow-device", entityId: "", kind: "projects" };
      const cached = await cache.readCached(address);
      await cache.writeCached(address, cached.value.map(project => ({ ...project, name: longProject })));
      await devices.cacheRenamedDevice("flow-device", longDevice);
    }, { longDevice, longProject });
    await expect.poll(() => bar.locator(".tb-project .tb-name").textContent()).toBe(longProject);
    await expect.poll(() => chip.getAttribute("title")).toBe(`Device: ${longDevice}`);
    const layout = await bar.evaluate(measureHeader);
    expect(layout).toMatchObject({ sameRow: true, buttonFits: true, buttonHit: true, chipShowsText: true, clearOfNavigation: true, slotEmpty: true });
    if (width === 375) {
      expect(layout).toMatchObject({ nameTruncates: true, chipTruncates: true });
    } else {
      expect(layout.identityWidth).toBeGreaterThan(280);
    }
    await captureLayout(page, `project-machine-long-${width}.png`);
  }, { width, height: width === 375 ? 812 : 800, hasTouch: width === 375 });
}, 30_000);
