import { expect, it } from "vitest";
import { captureLayout, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { shellHtml, SHELL_STYLES, settled } from "./chatMenuSeed.mjs";
import { expectNewHeadroom } from "./chatLandingAssertions.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";
import { expectHeadNames, nameTakesPress } from "./headNames.mjs";

async function seedWorkspaceLanding({ delayB = false, readB = false, deviceName } = {}) {
  const { App } = window.__layoutModules.app;
  const { DEVICES_ADDRESS, writeCached } = window.__layoutModules.cache;
  const { stampWorkspace } = window.__layoutModules.merge;
  const deviceId = "landing-device", projectId = "landing-project";
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  if (deviceName) {
    App.devices = [{ id: "home-device", name: "Home", status: "online" },
      { id: deviceId, name: deviceName, status: "offline" }];
    await writeCached(DEVICES_ADDRESS, App.devices);
    App.selectedDeviceId = "home-device";
  }
  window.__layoutModules.contexts.knownDeviceContext(deviceId);
  const workspaces = ["a", "b"].map((id) => stampWorkspace({
    id: `workspace-${id}`, project_id: projectId, entity_id: `run-${id}`, name: `Workspace ${id}`,
  }, deviceId));
  const rows = {}, threads = {};
  window.__writeLandingRow = (id, patch = {}) => {
    rows[id] = { ...rows[id], agents: rows[id].agents.map((agent) => ({ ...agent, ...patch })) };
    return writeCached({ deviceId, entityId: `run-${id}`, kind: "row" }, rows[id]);
  };
  window.__writeLandingThread = (id, first = 1) => writeCached({
    deviceId, entityId: `run-${id}`, kind: "thread", sub: `agent-${id}`,
  }, { ...threads[id], items: threads[id].items.slice(first - 1), olderItemsRemain: first > 1 });
  for (const id of ["a", "b"]) {
    rows[id] = {
      kind: "workspace", entity_id: `run-${id}`, workspace_id: `workspace-${id}`, project_id: projectId,
      agents: [{ id: `agent-${id}`, name: `Agent ${id}`, ordinal: 1, provider: "codex_app_server",
        state: "idle", working: false, unread_count: id === "b" && readB ? 0 : 19,
        read_through_sequence: id === "b" && delayB ? undefined : 11 }],
    };
    threads[id] = {
      items: Array.from({ length: 30 }, (_, index) => ({ type: "message", data: {
        sequence: index + 1, role: "agent", body: `Workspace ${id} message ${index + 1}`,
      } })), olderItemsRemain: false,
    };
    await window.__writeLandingRow(id);
    await window.__writeLandingThread(id, id === "b" && delayB ? 20 : 1);
  }
  await writeCached({ deviceId, entityId: "", kind: "projects" }, [{ id: projectId, project_id: projectId, name: "Build" }]);
  await writeCached({ deviceId, entityId: "", kind: "workspaces" }, workspaces);
  await window.__layoutModules.feed.startFeed();
  window.__workspaceRoute = (id) => ({ name: "workspace", deviceId, projectId, workspaceId: `workspace-${id}`, agent: `agent-${id}`, tab: "changes" });
  window.__openWorkspace = (id) => {
    App.route = window.__workspaceRoute(id);
    window.__layoutModules.shell.standShell(App.route);
  };
  window.__openWorkspace("a");
}

const linePosition = () => {
  const body = document.querySelector("#rail-body");
  const line = body.querySelector(".thread-unread-line");
  return { offset: line.getBoundingClientRect().top - body.getBoundingClientRect().top,
    top: body.scrollTop, height: body.clientHeight,
    // Reading starts below the head and the activity pill's room under it (#261).
    readingTop: Math.max(parseFloat(getComputedStyle(body).scrollPaddingTop),
      document.querySelector(".rail-head").getBoundingClientRect().bottom - body.getBoundingClientRect().top) };
};

async function mountWorkspaceLanding(page, basePath, options) {
  await mountLayout(page, shellHtml("desktop"), { basePath, styles: `${SHELL_STYLES} .thread-message{min-height:160px}` });
  await loadChatOverviewModules(page, basePath, { shell: "src/core/shell.js", contexts: "src/core/deviceContexts.js", router: "src/core/router.js", ...hostedLayoutModule });
  // The panel starts on the inbox: a link naming a conversation is what brings
  // it forward (core/shell.js `opensChat`), as it is in the app.
  await page.evaluate(standHostedLayout, "list");
  await page.evaluate(seedWorkspaceLanding, options);
  await page.waitForSelector(".thread-unread-line");
  await settled(page);
}

async function expectNewLanding(page) {
  await page.waitForSelector("#rail-body .thread-unread-line");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const position = await page.evaluate(linePosition);
  expectNewHeadroom(position.offset - position.readingTop, JSON.stringify(position));
}

it("fits a long cached workspace device name on a 320px phone", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    const deviceName = "Workshop Mac — Dedicated build and integration machine";
    await mountWorkspaceLanding(page, basePath, { deviceName });
    const header = page.locator(".rail-head");
    const label = header.locator(".chat-head-crumbs .chat-head-device");
    await page.evaluate(() => window.__writeLandingRow("a", { topic: "Check workspace changes" }));
    await header.getByText("Check workspace changes", { exact: true }).waitFor();
    await header.getByText(deviceName, { exact: true }).waitFor();
    expect(await header.locator(".chat-head-scope > span").textContent()).toBe("Workspace a");
    expect(await header.locator(".chat-head-device").getAttribute("title")).toBe(`Device: ${deviceName}`);
    // One chip, in the bar: the line under the topic names no device.
    expect(await header.locator(".chat-head-device").count()).toBe(1);
    expect(await header.locator(".rail-who").getByText(deviceName).count()).toBe(0);
    await captureLayout(page, "chat-device-workspace-phone.png");
    await expectHeadNames(header, { whole: ["project", "agent", "scope"], cut: ["device"] });
    const chip = await label.boundingBox();
    expect(chip.x).toBeGreaterThanOrEqual(0);
    expect(chip.x + chip.width).toBeLessThanOrEqual(320);
    expect(await nameTakesPress(header.locator("a.chat-head-project"))).toBe(true);
    expect(await label.evaluate((node) => {
      const crumbs = node.closest(".chat-head-crumbs");
      const project = crumbs.querySelector(".chat-head-project");
      const meta = node.closest(".rail-head").querySelector(".chat-head-meta");
      const scope = meta.querySelector(".chat-head-scope > span");
      const agent = meta.querySelector(".chat-head-identity .rail-who-name");
      return {
        clipped: node.scrollWidth > node.clientWidth,
        readable: node.clientWidth > 40,
        fits: [crumbs, meta].every((line) => line.scrollWidth <= line.clientWidth),
        followsProject: node.getBoundingClientRect().left >= project.getBoundingClientRect().right,
        namesFit: [project, scope, agent].every((part) => part.scrollWidth <= part.clientWidth),
      };
    })).toEqual({ clipped: true, readable: true, fits: true, followsProject: true, namesFit: true });
    const project = header.locator("a.chat-head-project");
    const href = await project.getAttribute("href");
    expect(href).toMatch(/\/project\/landing-project$/);
    await project.click();
    await page.waitForFunction((wanted) => location.hash === wanted, href);
    await page.evaluate(() => window.__layoutModules.shell.stopShell());
  }, { width: 320, height: 740 });
}, 30_000);

it("lands both workspace switches on New through opening repaints", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWorkspaceLanding(page, basePath);
    await expectNewLanding(page); // cold opening and switches share the visible edge
    for (const id of ["b", "a"]) {
      await page.evaluate((id) => {
        const body = document.querySelector("#rail-body");
        body.scrollTop = id === "b" ? body.scrollHeight : 80;
        window.__openWorkspace(id);
      }, id);
      await page.waitForFunction((id) => document.querySelector(".thread-body")?.textContent.includes(`Workspace ${id}`), id);
      await settled(page);
      await expectNewLanding(page);
      for (let repaint = 0; repaint < 3; repaint += 1) {
        await page.evaluate(({ id, repaint }) => window.__writeLandingRow(id, { topic: `Repaint ${repaint}` }), { id, repaint });
        await page.waitForFunction((repaint) => document.querySelector(".rail-who")?.textContent.includes(`Repaint ${repaint}`), repaint);
        await expectNewLanding(page);
      }
    }
    await page.evaluate(() => window.__layoutModules.shell.stopShell());
  });
}, 30_000);

it("lands a switched conversation after its roster cursor and older history arrive", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWorkspaceLanding(page, basePath, { delayB: true });
    await page.evaluate(() => window.__openWorkspace("b"));
    await page.waitForFunction(() => document.querySelector(".thread-body")?.textContent.includes("Workspace b message 20"));
    await settled(page);
    // #1211: with no cursor yet the switch lands at the end, unruled — and it
    // stays there once the cursor arrives below the window (20–30), because
    // no line can be drawn until history reaches it.
    const bottomGap = () => page.locator("#rail-body").evaluate((body) => body.scrollHeight - body.clientHeight - body.scrollTop);
    expect(await page.locator(".thread-unread-line").count()).toBe(0);
    expect(await bottomGap()).toBeLessThanOrEqual(1);
    await page.evaluate(() => window.__writeLandingRow("b", { read_through_sequence: 11, topic: "Cursor known" }));
    await page.waitForFunction(() => document.querySelector(".rail-who")?.textContent.includes("Cursor known"));
    await settled(page);
    expect(await page.locator(".thread-unread-line").count()).toBe(0);
    expect(await bottomGap()).toBeLessThanOrEqual(1);
    await page.evaluate(() => window.__writeLandingThread("b"));
    await page.waitForSelector(".thread-unread-line", { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector(".thread-body")?.textContent.includes("Workspace b message 1"), null, { timeout: 5000 });
    expect(await page.locator(".thread-unread-line").evaluate((line) => line.nextElementSibling.outerHTML)).toContain('data-sequence="12"');
    await settled(page);
    await expectNewLanding(page);
    await page.evaluate(() => window.__writeLandingThread("b"));
    await expectNewLanding(page);
    await page.evaluate(() => window.__layoutModules.shell.stopShell());
  });
}, 30_000);

it("keeps reader control during a switch's delayed opening", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWorkspaceLanding(page, basePath, { delayB: true });
    await page.evaluate(() => window.__openWorkspace("b"));
    await page.waitForFunction(() => document.querySelector(".thread-body")?.textContent.includes("Workspace b message 20"));
    await settled(page);
    await page.evaluate(() => {
      const body = document.querySelector("#rail-body");
      body.dispatchEvent(new WheelEvent("wheel"));
      body.scrollTop = 80;
      body.dispatchEvent(new Event("scroll"));
    });
    await page.evaluate(() => window.__writeLandingRow("b", { read_through_sequence: 21 }));
    await page.waitForSelector(".thread-unread-line");
    await settled(page);
    expect(await page.locator("#rail-body").evaluate((body) => body.scrollTop)).toBe(80);
    await page.evaluate(() => window.__layoutModules.shell.stopShell());
  });
}, 30_000);

it("lands a switched conversation with nothing unread at the end", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWorkspaceLanding(page, basePath, { readB: true });
    await page.evaluate(() => window.__openWorkspace("b"));
    await page.waitForFunction(() => document.querySelector(".thread-body")?.textContent.includes("Workspace b"));
    await settled(page);
    expect(await page.locator(".thread-unread-line").count()).toBe(0);
    expect(await page.locator("#rail-body").evaluate((body) => body.scrollHeight - body.clientHeight - body.scrollTop)).toBeLessThanOrEqual(1);
    await page.evaluate(() => window.__layoutModules.shell.stopShell());
  });
}, 30_000);

it("lands workspace links from the inbox and task surfaces and browser back", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWorkspaceLanding(page, basePath);
    await page.evaluate(() => {
      const { App, initRouter } = window.__layoutModules.app;
      const { hashFromRoute } = window.__layoutModules.router;
      history.replaceState(null, "", hashFromRoute(window.__workspaceRoute("a")));
      App.gated = false;
      initRouter();
      const link = document.createElement("a");
      link.id = "inbox-workspace-link";
      link.href = hashFromRoute(window.__workspaceRoute("b"));
      link.textContent = "Workspace b";
      document.querySelector("#inbox-list").append(link);
      // One column shows the inbox or the conversation. Back is the host's to
      // wire (core/conversationHost.js, sidePanelMotion.test.js); here the
      // panel is turned to the inbox the way Back turns it.
      window.__layoutModules.layout.revealFace("list", { still: true });
    });
    await page.locator("#inbox-workspace-link").click();
    await page.waitForFunction(() => document.body.dataset.panelFace === "detail");
    await page.waitForFunction(() => document.querySelector(".thread-body")?.textContent.includes("Workspace b"));
    await expectNewLanding(page);
    await page.evaluate(() => {
      const link = document.createElement("a");
      link.id = "task-workspace-link";
      link.href = window.__layoutModules.router.hashFromRoute(window.__workspaceRoute("a"));
      link.textContent = "Assigned workspace";
      document.querySelector("#root").append(link);
    });
    await page.locator("#task-workspace-link").click();
    await page.waitForFunction(() => document.querySelector(".thread-body")?.textContent.includes("Workspace a"));
    await expectNewLanding(page);
    await page.evaluate(() => { location.hash = window.__layoutModules.router.hashFromRoute(window.__workspaceRoute("b")); });
    await page.waitForFunction(() => document.querySelector(".thread-body")?.textContent.includes("Workspace b"));
    await expectNewLanding(page);
    await page.goBack();
    await page.waitForFunction(() => document.querySelector(".thread-body")?.textContent.includes("Workspace a"));
    await expectNewLanding(page);
    await page.evaluate(() => window.__layoutModules.shell.stopShell());
  });
}, 30_000);
