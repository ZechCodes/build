// The Agents overview in a real browser. Since #1667 it is a body of the one
// conversation host: the shell mounts the rail hosted with `agentView:
// "overview"` (core/shell.js `mountRail`, the Agents button in core/inboxShell.js),
// and a conversation the overview opens outside its own owner goes to the host
// through `navigateChat`, the page staying where it is. The strip, its overview
// toggle, the pin and the popover's notch went with the right rail.
import assert from "node:assert/strict";
import { it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { loadChatOverviewModules, seedChatOverview } from "./chatOverviewSeed.mjs";
import { hostedLayoutModule, hostedShellHtml, standHostedLayout } from "./hostedChatShell.mjs";

const markup = hostedShellHtml({ toolbar: "Build / Workspace",
  root: '<h1>Workspace</h1><button id="workspace-action">Review changes</button>' });
// The page's own control stands at its far side, clear of a panel floating
// over its near one.
const PAGE_STYLES = "#toolbar{padding:12px 20px} #root{padding:24px;text-align:right} #root h1{font-size:20px}";

/** What the shell adds to the rail it hosts for the Agents overview. */
const HOSTED_OVERVIEW = { hosted: true, agentView: "overview" };

/** Runs in the page: nothing measured is still moving. The shell's columns and
 *  the side panel move on the layout's own transitions as the panel docks or
 *  floats, and the rail's panel on its own; a rect read before they end is a
 *  frame of the move. Each element's own animations only — a working agent's
 *  pulse never ends. */
const railSettled = () => ["#shell", "#side-panel", "#conversation-host", ".rail-panel"]
  .every((selector) => !document.querySelector(selector)?.getAnimations().length);

const rects = () => {
  const rect = (selector) => {
    const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
    return { x, y, width, height };
  };
  const action = rect("#workspace-action");
  return {
    page: rect("#view"), side: rect("#side-panel"), host: rect("#conversation-host"), panel: rect(".rail-panel"),
    pageHit: document.elementFromPoint(action.x + action.width / 2, action.y + action.height / 2)?.id || null,
  };
};

const sameRect = (actual, expected) => {
  for (const key of ["x", "y", "width", "height"]) {
    assert.ok(Math.abs(actual[key] - expected[key]) <= 1,
      `${key}: ${actual[key]} differs from ${expected[key]}`);
  }
};

const MODELS = { default_provider: "codex", providers: [{ id: "codex", label: "Codex", models: [], efforts: [] }] };

it("shows the agent overview in the conversation's own box, docked and floating", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, markup, { basePath, styles: PAGE_STYLES });
    await loadBrowserModules(page, {
      rail: "src/core/agentRail.js",
      cache: "src/core/localCache.js",
      ...hostedLayoutModule,
    }, basePath);
    await page.evaluate(standHostedLayout);
    await page.evaluate(async (models) => {
      const { mountAgentRail } = window.__layoutModules.rail;
      const { writeCached } = window.__layoutModules.cache;
      await writeCached({ deviceId: "layout-device", entityId: "layout-run", kind: "row", sub: "" }, {
        run_id: "layout-run", project_id: "layout-project", agents: [{
          id: "layout-agent", ordinal: 1, provider: "codex", state: "live",
          name: "Layout agent", topic: "Checking overview bounds", working: true, unread_count: 0,
        }],
      });
      window.__workspaceClicks = 0;
      document.querySelector("#workspace-action").addEventListener("click", () => { window.__workspaceClicks += 1; });
      // The shell stands a rail anew to turn the host between a conversation
      // and the overview (core/shell.js `reconcileStandingRail`).
      window.__standRail = (view = {}) => {
        window.__layoutRail?.dispose();
        window.__layoutRail = mountAgentRail(document.querySelector("#agent-rail"), {
          kind: "project", deviceId: "layout-device", projectId: "layout-project", entityId: "layout-run",
          hosted: true, ...view, call: async (method) => (method === "models.list" ? models : { items: [] }),
        });
      };
      window.__standRail();
    }, MODELS);
    const standRail = (view) => page.evaluate((next) => window.__standRail(next), view);

    await page.waitForFunction(() => document.querySelector("#rail-panel .rail-who-name")?.textContent === "Layout agent", null, { timeout: 5000 });
    await page.waitForFunction(railSettled, null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => document.body.dataset.layout), "one");
    const dockedChat = await page.evaluate(rects);
    assert.ok(dockedChat.panel.width > 0);
    await standRail({ agentView: "overview" });
    await page.waitForSelector("#rail-panel .rail-overview-list", { timeout: 5000 });
    await page.waitForFunction(railSettled, null, { timeout: 5000 });
    const dockedOverview = await page.evaluate(rects);
    // #148: the overview is a body of the one panel, so it has the panel's box.
    sameRect(dockedOverview.panel, dockedChat.panel);
    sameRect(dockedOverview.host, dockedChat.host);
    assert.equal(dockedOverview.pageHit, "workspace-action");
    assert.ok(dockedOverview.panel.x + dockedOverview.panel.width <= dockedOverview.page.x,
      "the docked overview must end before the page begins");
    await page.locator("#workspace-action").click();
    assert.equal(await page.evaluate(() => window.__workspaceClicks), 1);
    assert.equal(await page.locator("#rail-panel .rail-overview-list").isVisible(), true, "a docked panel stays");

    // Floating over the page: the same body in the card's box, the page's own
    // controls still the page's to take.
    await page.evaluate(() => {
      const { layout } = window.__layoutModules;
      layout.setLayoutPreference("workspace");
      layout.setPanelOpen(true);
    });
    await page.waitForSelector('body[data-layout="workspace"].panel-open', { state: "attached", timeout: 5000 });
    await page.waitForFunction(railSettled, null, { timeout: 5000 });
    const floatingOverview = await page.evaluate(rects);
    assert.equal(floatingOverview.pageHit, "workspace-action");
    assert.equal(floatingOverview.side.x, 0, "the floating side panel starts at the viewport edge");
    const floatingRight = floatingOverview.panel.x + floatingOverview.panel.width;
    assert.ok(floatingOverview.page.x < floatingRight
      && floatingRight < floatingOverview.page.x + floatingOverview.page.width,
      "the floating overview lies over the page, which has the side panel's room too");
    assert.ok(floatingOverview.page.width > dockedOverview.page.width, "the page takes the room the dock had");

    // A row pressed while it is out: the same card, now that agent's chat.
    await page.locator('#rail-panel [data-overview-agent="layout-agent"]').click();
    await page.waitForFunction(() => !document.querySelector("#rail-panel .rail-overview-list")
      && document.querySelector("#rail-panel .rail-who-name")?.textContent === "Layout agent", null, { timeout: 5000 });
    await page.waitForFunction(railSettled, null, { timeout: 5000 });
    const floatingChat = await page.evaluate(rects);
    sameRect(floatingOverview.panel, floatingChat.panel);
    sameRect(floatingOverview.host, floatingChat.host);

    // A press on the page is the page's, and puts the floating panel away.
    await page.locator("#workspace-action").click();
    assert.equal(await page.evaluate(() => window.__workspaceClicks), 2);
    await page.waitForSelector("body:not(.panel-open)", { state: "attached", timeout: 5000 });
  }, { width: 1320, height: 850 });
}, 30_000);

it("opens the existing create-agent view for a workspace route", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, markup, { basePath });
    await loadBrowserModules(page, {
      rail: "src/core/agentRail.js",
      cache: "src/core/localCache.js",
      ...hostedLayoutModule,
    }, basePath);
    await page.evaluate(standHostedLayout);
    await page.evaluate(async (models) => {
      const { mountAgentRail } = window.__layoutModules.rail;
      const { writeCached } = window.__layoutModules.cache;
      await writeCached({ deviceId: "layout-device", entityId: "workspace-run", kind: "row", sub: "" }, {
        entity_id: "workspace-run", project_id: "layout-project", agents: [{
          id: "layout-agent", ordinal: 1, provider: "codex", state: "live", name: "Existing agent",
        }],
      });
      window.__layoutRail = mountAgentRail(document.querySelector("#agent-rail"), {
        kind: "workspace", deviceId: "layout-device", projectId: "layout-project", workspaceId: "workspace-2",
        entityId: "workspace-run", projectAgent: { projectId: "layout-project" }, addingAgent: true, hosted: true,
        call: async (method) => (method === "models.list" ? models : { items: [] }),
      });
    }, MODELS);
    await page.waitForSelector(".rail-panel:not([aria-hidden='true']) .rail-newagent");
    assert.equal(await page.locator("#conversation-host .rail-newagent").isVisible(), true);
  });
}, 30_000);

// The reader on a workspace's page with the project's agent in the host asks
// for Agents: the overview is the PAGE's (core/inboxShell.js `pageAgentsRoute`
// names the page's route, and the shell stands the rail on it), so it lists
// this workspace and the project's agent, not every workspace of the project.
it("keeps overview scope on the workspace page after opening the project agent", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, markup, { basePath });
    await loadBrowserModules(page, {
      rail: "src/core/agentRail.js",
      cache: "src/core/localCache.js",
      merge: "src/core/feedMerge.js",
      ...hostedLayoutModule,
    }, basePath);
    await page.evaluate(standHostedLayout);
    await page.evaluate(async (models) => {
      const { mountAgentRail } = window.__layoutModules.rail;
      const { writeCached } = window.__layoutModules.cache;
      const { stampWorkspace } = window.__layoutModules.merge;
      const deviceId = "layout-device";
      const projectId = "layout-project";
      const row = (entityId, agentId, name) => ({
        entity_id: entityId, project_id: projectId,
        agents: [{ id: agentId, name, ordinal: 1, provider: "codex", state: "live" }],
      });
      for (const [entityId, agentId, name] of [
        ["project-run", "project-agent", "Project agent"],
        ["workspace-run", "workspace-agent", "Current workspace agent"],
        ["other-run", "other-agent", "Other workspace agent"],
      ]) {
        await writeCached({ deviceId, entityId, kind: "row", sub: "" }, row(entityId, agentId, name));
      }
      await writeCached({ deviceId, entityId: "", kind: "workspaces" }, [
        { id: "workspace-1", project_id: projectId, entity_id: "workspace-run", name: "Current workspace" },
        { id: "workspace-2", project_id: projectId, entity_id: "other-run", name: "Other workspace" },
      ].map((workspace) => stampWorkspace(workspace, deviceId)));
      const call = async (method) => (method === "models.list" ? models : { items: [] });
      const stand = (context) => {
        window.__layoutRail?.dispose();
        window.__layoutRail = mountAgentRail(document.querySelector("#agent-rail"),
          { deviceId, projectId, hosted: true, call, ...context });
      };
      // What an inbox row of the project's agent stands in the host…
      window.__standProjectAgent = () => stand({ kind: "project", entityId: "project-run" });
      // …and what the Agents button stands there from the workspace's page.
      window.__standPageOverview = () => stand({ kind: "workspace", workspaceId: "workspace-1",
        entityId: "workspace-run", projectAgent: { projectId, entityId: "project-run", name: "Build" },
        agentView: "overview" });
      window.__standProjectAgent();
    }, MODELS);

    await page.waitForFunction(() => document.querySelector("#rail-panel .rail-who-name")?.textContent === "Project agent", null, { timeout: 5000 });
    await page.evaluate(() => window.__standPageOverview());
    await page.waitForSelector('[data-overview-agent="workspace-agent"]', { timeout: 5000 });
    const agents = await page.locator(".rail-overview-row").evaluateAll((rows) => rows.map((row) => row.dataset.overviewAgent));
    assert.deepEqual(agents.sort(), ["project-agent", "workspace-agent"]);
  });
}, 30_000);

// #117, unmocked end to end: the production rail on a cached project, moved
// from the workspace's overview out to the project's, capped there, and back
// into another workspace through its heading and its See all.
it("moves the chat overview between one workspace and the whole project", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, markup, { basePath });
    await loadChatOverviewModules(page, basePath, hostedLayoutModule);
    await page.evaluate(standHostedLayout);
    await page.evaluate(seedChatOverview, HOSTED_OVERVIEW);
    // Every section; an unwatched agent is under its workspace wearing the
    // not-watching mark (#105, #186).
    const sections = () => page.locator(".rail-overview-list > .rail-overview-section").evaluateAll((all) => all.map((section) => ({
      name: section.getAttribute("aria-label"),
      agents: [...section.querySelectorAll(".rail-overview-row")].map((row) => row.dataset.overviewAgent),
      seeAll: !!section.querySelector(".rail-overview-see-all"),
    })));
    const sectionsNamed = (names) => page.waitForFunction((wanted) => JSON.stringify([...document
      .querySelectorAll(".rail-overview-list > .rail-overview-section")].map((section) => section.getAttribute("aria-label")))
      === JSON.stringify(wanted), names, { timeout: 5000 });
    const notWatching = () => page.locator('.rail-overview-section .rail-overview-row-unwatched')
      .evaluateAll((rows) => rows.map((row) => row.dataset.overviewAgent));

    await sectionsNamed(["Project agents", "chat-overview-nav"]);
    await page.locator("#rail-panel .rail-overview-up").click();
    // #186: what needs the reader first (spa-flaky-tests has an unread), then
    // what is working (chat-overview-nav), then the quiet, then the empty.
    await sectionsNamed(["Project agents", "spa-flaky-tests", "chat-overview-nav", "landing-page",
      "relay-candidates", "review-system-plan"]);
    assert.deepEqual((await sections()).map(({ agents, seeAll }) => [agents.length, seeAll]),
      [[1, false], [3, true], [1, false], [2, false], [0, false], [0, false]]);
    assert.deepEqual(await notWatching(), ["quiet-review"]);
    // A workspace with no agents keeps its way in and its +.
    assert.equal(await page.locator('.rail-overview-section[aria-label="review-system-plan"] .rail-overview-add').count(), 1);
    await page.locator('.rail-overview-open[data-overview-scope="workspace-new"]').click();
    await sectionsNamed(["Project agents", "review-system-plan"]);
    await page.locator("#rail-panel .rail-overview-up").click();
    assert.equal(await page.locator("#rail-panel .rail-overview-up").count(), 0);

    await page.locator('.rail-overview-list > .rail-overview-section .rail-overview-open[data-overview-scope="workspace-quiet"]').click();
    await sectionsNamed(["Project agents", "landing-page"]);
    assert.deepEqual(await notWatching(), ["quiet-review"]);
    await page.locator("#rail-panel .rail-overview-up").click();
    await page.locator('.rail-overview-see-all[data-overview-scope="workspace-busy"]').click();
    await sectionsNamed(["Project agents", "spa-flaky-tests"]);
    // Unread and working agents lead; the rest by last word.
    assert.deepEqual((await sections())[1].agents, ["busy-2", "busy-3", "busy-5", "busy-4", "busy-1"]);
  });
}, 30_000);

// #192: the right of every workspace heading is three fixed slots — unread
// pill, working dot, + — on one gap, so the dot and the + stand in the same
// columns on every heading, the dot is drawn (idle) even when nothing works,
// and the +'s 44px press does not widen the visual gap.
it("keeps the heading's pill, dot and + on one gap and in one column", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, markup, { basePath });
    await loadChatOverviewModules(page, basePath, { tracker: "src/core/trackerCache.js", fixture: "test/agentsOverviewFixture.js", ...hostedLayoutModule });
    await page.evaluate(standHostedLayout);
    await page.evaluate(async (hostedOverview) => {
      const { mountAgentRail } = window.__layoutModules.rail;
      const { writeCached } = window.__layoutModules.cache;
      const { stampWorkspace } = window.__layoutModules.merge;
      const { writeTasksRecord } = window.__layoutModules.tracker;
      const { writeAgentsOverviewFixture, overviewRailContext } = window.__layoutModules.fixture;
      // The pill belongs to watched news; opt this layout fixture's reviewer in.
      await writeAgentsOverviewFixture({ writeCached, stampWorkspace, writeTasksRecord, watching: ["pr-reviewer"] });
      window.__layoutRail = mountAgentRail(document.querySelector("#agent-rail"), { ...overviewRailContext(), ...hostedOverview });
    }, HOSTED_OVERVIEW);
    await page.waitForFunction(() => document.querySelectorAll("#rail-panel .rail-overview-section").length >= 5, null, { timeout: 5000 });
    await page.waitForFunction(railSettled);

    const heads = await page.evaluate(() => {
      const box = (node) => { const { left, right, top, bottom, width, height } = node.getBoundingClientRect(); return { left, right, top, bottom, width, height }; };
      const glyph = (button) => { const range = document.createRange(); range.selectNodeContents(button); return box(range); };
      const list = document.querySelector(".rail-overview-list");
      return {
        scrollsSideways: list.scrollWidth > list.clientWidth,
        heads: [...document.querySelectorAll('.rail-overview-section[aria-label]:not([aria-label="Project agents"]) .rail-overview-section-head')].map((head) => {
          const pill = head.querySelector(".rail-overview-need:not(.is-error)");
          const dot = head.querySelector(".rail-overview-live, .rail-overview-idle");
          const add = head.querySelector(".rail-overview-add");
          return { name: head.closest("section").getAttribute("aria-label"), head: box(head),
            pill: pill && box(pill), dot: dot && { ...box(dot), className: dot.className }, add: box(add), plus: glyph(add) };
        }),
      };
    });
    assert.equal(heads.heads.length, 4, "every workspace has a heading");
    assert.equal(heads.scrollsSideways, false, "the +'s press target stays inside the list");
    const first = heads.heads[0];
    for (const head of heads.heads) {
      assert.ok(head.dot, `${head.name}: the working dot is drawn`);
      assert.ok(Math.abs(head.head.height - 36) <= 1, `${head.name}: heading height ${head.head.height}`);
      assert.ok(Math.abs(head.add.width - 44) <= 1 && Math.abs(head.add.height - 44) <= 1, `${head.name}: + press ${head.add.width}x${head.add.height}`);
      // One column for the dot and one for the +, whatever the heading holds.
      assert.ok(Math.abs(head.dot.left - first.dot.left) <= 1, `${head.name}: dot at ${head.dot.left}, first at ${first.dot.left}`);
      assert.ok(Math.abs(head.plus.left - first.plus.left) <= 1, `${head.name}: + at ${head.plus.left}, first at ${first.plus.left}`);
      const dotToPlus = head.plus.left - head.dot.right;
      if (head.pill) {
        const pillToDot = head.dot.left - head.pill.right;
        assert.ok(Math.abs(pillToDot - dotToPlus) <= 1, `${head.name}: pill→dot ${pillToDot} vs dot→+ ${dotToPlus}`);
      }
      assert.ok(dotToPlus >= 6 && dotToPlus <= 10, `${head.name}: dot→+ ${dotToPlus} is not the rows' gap`);
    }
    // The project's heading has no +, and its dot stands in the same column.
    const projectDot = await page.evaluate(() => document.querySelector('.rail-overview-section[aria-label="Project agents"] .rail-overview-idle')?.getBoundingClientRect().left);
    assert.ok(Math.abs(projectDot - first.dot.left) <= 1, `project dot at ${projectDot}, workspace dots at ${first.dot.left}`);
    const byName = Object.fromEntries(heads.heads.map((head) => [head.name, head]));
    assert.equal(byName["skrift-fixes"].dot.className, "rail-overview-live");
    assert.equal(byName["skrift-review"].dot.className, "rail-overview-idle");
    assert.ok(byName["skrift-review"].pill, "skrift-review carries its unread pill");
    assert.equal(byName["issue-implementation-audit"].pill, null, "no pill for nothing unread");
  }, { width: 1320, height: 850 });
}, 30_000);

// #192 review: the +'s 44px press reaches under the working dot, so a press
// on the dot has to open Add too, while the dot keeps its own hover — its
// status word is the tooltip, not the +'s — and the pill beside it stays inert.
it("opens Add from a press on the working dot as from the + itself, and the dot keeps its tooltip", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, markup, { basePath });
    await loadChatOverviewModules(page, basePath, { tracker: "src/core/trackerCache.js", fixture: "test/agentsOverviewFixture.js", ...hostedLayoutModule });
    await page.evaluate(standHostedLayout);
    await page.evaluate(async (hostedOverview) => {
      const { mountAgentRail } = window.__layoutModules.rail;
      const { writeCached } = window.__layoutModules.cache;
      const { stampWorkspace } = window.__layoutModules.merge;
      const { writeTasksRecord } = window.__layoutModules.tracker;
      const { writeAgentsOverviewFixture, overviewRailContext } = window.__layoutModules.fixture;
      // Keep an unread pill to check its inert press beside the working dot.
      await writeAgentsOverviewFixture({ writeCached, stampWorkspace, writeTasksRecord, watching: ["pr-reviewer"] });
      // The shell's seam (core/shell.js `openChatRoute`): the host takes the
      // conversation and says so, and the page is not navigated.
      window.__layoutRail = mountAgentRail(document.querySelector("#agent-rail"), { ...overviewRailContext(), ...hostedOverview,
        navigateChat: (route) => { window.__openedChat = route; return true; } });
    }, HOSTED_OVERVIEW);
    await page.waitForFunction(() => document.querySelectorAll("#rail-panel .rail-overview-section").length >= 5, null, { timeout: 5000 });
    await page.waitForFunction(railSettled);

    const centre = (name, selector) => page.evaluate(([sectionName, wanted]) => {
      const { left, right, top, bottom } = document.querySelector(`.rail-overview-section[aria-label="${sectionName}"] .rail-overview-section-head ${wanted}`).getBoundingClientRect();
      return { x: (left + right) / 2, y: (top + bottom) / 2, left, right, top, bottom };
    }, [name, selector]);
    // What the press asked the host to open, and whether the page moved for it.
    const openedAfterClick = async (point) => {
      await page.evaluate(() => { window.__openedChat = null; });
      await page.mouse.click(point.x, point.y);
      await page.waitForTimeout(50);
      return page.evaluate(() => ({ route: window.__openedChat, hash: window.location.hash }));
    };
    const opensAdd = ({ route, hash }, workspaceId) => route?.name === "workspace" && route.workspaceId === workspaceId
      && route.newAgent === true && hash === "";
    const NOTHING_OPENED = { route: null, hash: "" };

    // The tooltip a hover shows is the innermost hovered element's title.
    const hoveredTitle = async (point) => {
      await page.mouse.move(point.x, point.y);
      return page.evaluate(() => { const hovered = [...document.querySelectorAll(":hover")]; const top = hovered.at(-1);
        return { className: top?.className, title: top?.closest("[title]")?.title || null }; });
    };
    for (const [name, workspaceId, dotClass, word] of [["skrift-review", "ws-review", ".rail-overview-idle", "Nothing working"], ["skrift-fixes", "ws-fixes", ".rail-overview-live", "1 working"]]) {
      const dot = await centre(name, dotClass);
      assert.deepEqual(await hoveredTitle(dot), { className: dotClass.slice(1), title: word }, `${name}: hovering the dot shows its status`);
      assert.ok(opensAdd(await openedAfterClick(dot), workspaceId), `${name}: a press on the dot opens Add`);
      // Inside the +'s box but outside the heading's 36px band: still the +.
      const press = await centre(name, ".rail-overview-add");
      assert.ok(opensAdd(await openedAfterClick({ x: press.right - 3, y: press.top + 3 }), workspaceId), `${name}: a press at the +'s corner opens Add`);
      assert.ok(opensAdd(await openedAfterClick({ x: press.x, y: press.y }), workspaceId), `${name}: a press on the + opens Add`);
    }
    // The pill is not the +.
    const pill = await centre("skrift-review", ".rail-overview-need");
    assert.deepEqual(await openedAfterClick(pill), NOTHING_OPENED, "a press on the unread pill opens nothing");
    // The project's dot has no + under it: its own tooltip, and no Add.
    const projectDot = await centre("Project agents", ".rail-overview-idle");
    assert.deepEqual(await hoveredTitle(projectDot), { className: "rail-overview-idle", title: "Nothing working" });
    assert.deepEqual(await openedAfterClick(projectDot), NOTHING_OPENED, "a press on the project's dot opens nothing");
  }, { width: 1320, height: 850 });
}, 30_000);
