import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { pressRowAction } from "./inboxRowPress.mjs";
import { inboxTaskSelector, groupInboxBy, openInboxFilters, closeInboxFilters } from "./inboxGrouping.mjs";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const body = readFileSync("index.html", "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const modules = {
  layout: "src/core/layoutController.js", shell: "src/core/shell.js", conversation: "src/core/conversationHost.js", notices: "src/core/notify.js", noticeScope: "src/core/spaceNotices.js",
  popover: "src/core/composerPopover.js", app: "src/app.js", gate: "src/views/gate.js", cache: "src/core/localCache.js", tracker: "src/core/trackerCache.js",
  settings: "src/core/settingsRecords.js", store: "src/core/spaces.js", alerts: "src/core/alertCache.js",
  alertStore: "src/core/alertStore.js", theme: "src/core/theme.js", view: "src/core/spaceView.js",
};
const session = await useLayoutSession([], [Object.values(modules)]);
const account = "8119b7b0-76c1-4b75-9d5e-914f95326da4";
const work = "5158c012-b336-44a5-8826-023b2297bbfa";
const device = "computer";
const show = async page => {
  if (!await page.locator("#inbox-header").isVisible() || await page.locator("#inbox-rail[inert]").count())
    await page.locator("#inbox-open").click();
};

async function boot(page, basePath, seed = false, count = 0) {
  page.setDefaultTimeout(5000);
  await page.route("**/api/devices", route => route.abort());
  await mountLayout(page, body, { basePath });
  await page.evaluate(({ account, device, work, seed, count }) => {
    const meta = document.createElement("meta");
    meta.name = "build-account-id";
    meta.content = account;
    document.head.append(meta);
    if (seed) {
      localStorage["build.spaces.v1:" + account] = JSON.stringify({ version: 1, revision: 1, deletedIds: [], spaces: [
        { id: "default", name: "Default", icon: { kind: "default" }, order: 0 },
        { id: work, name: "Studio", icon: { kind: "emoji", emoji: "🌙" }, order: 1 },
      ] });
      localStorage["build.spaces.support:" + account + ":" + device] = "1";
      if (count) {
        const key = "build.spaces.v1:" + account;
        const settings = JSON.parse(localStorage[key]);
        if (count === 1) settings.spaces.pop();
        const icons = ["🌱","🛶","🎨","💡","🪴","🧩","🍊","🪐","🎬","🧵","☕","🛠️","📚","🎒","🎯"];
        while (settings.spaces.length < count) {
          const order = settings.spaces.length;
          settings.spaces.push({id:crypto.randomUUID(), name:order === 2 ? "Garden" : "Space " + order,
            icon:{kind:"emoji",emoji:icons[order-2]}, order});
        }
        localStorage[key] = JSON.stringify(settings);
      }
    }
    // Check every paint including the first one. HTML includes hidden nodes,
    // tooltips, ARIA and the tab title. Check live form values separately.
    window.leaks = [];
    window.audit = () => {
      if (!window.watch) return;
      const current = window.__layoutModules?.store?.readSpaces().openId;
      if (current) window.watch = current === work ? "PublicOnly" : "HiddenOnly";
      const values = [...document.querySelectorAll("input,textarea,select")].map(el => el.value);
      const html = [location.href, document.documentElement.outerHTML, ...values].join(" ");
      const found = html.indexOf(window.watch);
      if (found >= 0 && !window.leaks.length) window.leaks.push(html.slice(found - 80, found + 100));
    };
    window.watch = sessionStorage["build.spaces.open:" + account] === work ? "PublicOnly" : "HiddenOnly";
    requestAnimationFrame(function scan() { window.audit(); requestAnimationFrame(scan); });
  }, { account, device, work, seed, count });
  await loadBrowserModules(page, modules, basePath);
  if (seed) await seedCache(page, count);
  await page.evaluate(async () => {
    const { app, gate } = window.__layoutModules;
    app.initRouter();
    await gate.boot();
  });
  await show(page);
}

async function seedCache(page, count) {
  await page.evaluate(async ({ deviceId, work, count }) => {
    const { cache, tracker, settings, alerts } = window.__layoutModules;
    const address = kind => ({ deviceId, kind, entityId: "" });
    const now = new Date().toISOString();
    const projects = (count ? ["Website","Field notes"] : ["PublicOnly", "HiddenOnly"]).map((name, index) => ({
      name: count ? name : name + " project", id: "p" + index, project_id: "p" + index, projectKey: deviceId + "/p" + index,
      deviceId, environment_id: "env", entity_id: "run" + index, ...(index && !count ? { space_id: work } : {}),
    }));
    const workspaces = projects.map(({ id, name, projectKey }) => ({ id: "w" + id, workspace_id: "w" + id,
      deviceId, projectKey, name: name + " workspace", project_id: id, status: "ready", directories: [] }));
    const items = projects.map(({ id, name, projectKey, entity_id }, index) => ({
      kind: "branch", project_id: id, projectKey, deviceId, run_id: entity_id, last_activity_ms: Date.now(),
      agents: [{ id: "a" + index, name: count ? (index ? "Research" : "Design review") : name + " agent", provider: "codex_app_server", watched: true, level: "messages",
        unread_count: 1, last_message_at: now, inbox_pinned: true }],
    }));
    await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Computer" }]);
    await cache.writeCached(address("device-method-support"),{methods:["inbox.snooze","inbox.completeChat"]});
    await cache.writeCached(address("projects"), projects);
    await cache.writeCached(address("device-projects"), projects);
    await cache.writeCached(address("archive"), {items:projects.map(({id,name})=>({
      kind:"task",project_id:id,task_id:"archived-"+id,title:name+" archive",project:name
    }))});
    await cache.writeCached(address("workspaces"), workspaces);
    if (!count) for (const item of items) {
      Object.assign(item, {kind:"project", entity_id:item.run_id, pinned_agent_id:item.agents[0].id});
      await cache.writeCached({deviceId, entityId:item.run_id, kind:"row"},item);
    }
    await cache.writeCached(address("feed"), { items, projects, workspaces, runs: items });
    await cache.writeCached(address("environment-support"), { list: true, createProject: true, projectOnly: true, projectRename: true });
    await cache.writeCached(address("environments"), [{environment_id:"env",name:"Development",project_ids:["p0","p1"]}]);
    await alerts.rememberAlertSupport(deviceId, { alerts: { v1: true } });
    for (const project of projects) {
      await settings.writeProjectSetting(deviceId, project);
      const task = { id: "task" + project.id, number: 1, project_id: project.id, title: count ? (project.id === "p0" ? "Review the new landing page" : "Organize interview notes") : project.name + " task",
        state: "open", status: "in_progress", watched: true, updated_at: now, created_at: now };
      await tracker.writeTasksRecord(deviceId, project.id, tracker.tasksRecord([task], []));
      await tracker.writeTaskRecord(deviceId, project.id, task.id, { task, timeline: [] });
    }
  }, { deviceId: device, work, count });
}

async function clean(page) {
  expect(await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    window.audit();
    return window.leaks;
  })).toEqual([]);
}

async function incoming(page) {
  const alert = alertOf({ source: {kind:"agent",entity_id:"run1",agent_id:"a1",message_id:"m-1"},
    place: {project_id:"p1",agent_id:"a1"}, title:"HiddenOnly alert",text:"HiddenOnly question" });
  await page.evaluate(async ({ deviceId, alert }) => {
    const { cache, alerts, tracker } = window.__layoutModules;
    const address = { deviceId, entityId:"", kind:"feed" };
    const feed = (await cache.readCached(address)).value;
    Object.assign(feed.items[1].agents[0], { unread_count: 2, last_message_preview: "HiddenOnly incoming" });
    await cache.writeCached(address,feed);
    await cache.writeCached({deviceId,entityId:"run1",kind:"row"},feed.items[1]);
    await cache.writeCached({deviceId,entityId:"run1",kind:"thread",sub:"a1"}, {
      items:[{type:"message",data:{sequence:1,role:"agent",body:"HiddenOnly incoming"}}],deliveredSequence:1,
    });
    await alerts.writeAlerts(deviceId,[alert]);
    const record = await tracker.readTasksRecord(deviceId,"p1");
    record.tasks[0].title = "HiddenOnly task change";
    await tracker.writeTasksRecord(deviceId,"p1",record);
  }, {deviceId:device,alert});
}

const openId = page => page.evaluate(() => window.__layoutModules.store.readSpaces().openId);
const route = async (page,hash) => {
  await page.evaluate(hash => { location.hash = hash; }, hash);
  await page.waitForFunction(hash => location.hash === hash, hash);
  await clean(page);
};

for (const viewport of [{width:390,height:844,hasTouch:true},{width:1440,height:900}]) {
  it(`isolates the cached shell, incoming work and two windows at ${viewport.width}px`, async () => {
    await session.withPage(async ({page,basePath}) => {
      await boot(page,basePath,true);
      await groupInboxBy(page,"projects");
      await page.getByText("PublicOnly project", {exact:true}).first().waitFor({state:"attached"});
      await clean(page);
      await incoming(page);
      await pressRowAction(page,page.locator(inboxTaskSelector("taskp0")),"snooze",viewport);
      await page.locator(".inbox-row-menu").waitFor();
      await clean(page);
      await page.keyboard.press("Escape");
      await openInboxFilters(page);
      await clean(page);
      await closeInboxFilters(page);
      await page.locator("[data-inbox-search]").click();
      for (const tab of await page.locator("[data-search-tab]:visible").all()) {
        await tab.click();
        await clean(page);
      }
      await page.keyboard.press("Escape");
      await clean(page);
      for (const kind of ["agent","task","workspace","project"]) {
        await show(page);
        await page.locator("#inbox-add button").first().click();
        await page.locator(`[data-inbox-create="${kind}"]`).click();
        const form = page.locator(kind === "agent" || kind === "task" ? "[data-create-project]" : "#create-scrim");
        await form.waitFor();
        await clean(page);
        await page.keyboard.press("Escape");
        await form.waitFor({state:"detached"});
      }
      await page.reload();
      await boot(page,basePath);
      await clean(page);
      const other = await page.context().newPage();
      await other.goto(page.url());
      await boot(other,basePath);
      await other.evaluate(() => { window.watch = "PublicOnly"; location.hash = "#/device/computer/project/p1"; });
      await expect.poll(() => openId(other)).toBe(work);
      await other.getByText("HiddenOnly project",{exact:true}).first().waitFor({state:"attached"});
      await clean(other);
      const alertTitles = tab => tab.evaluate(async () => {
        const {alertStore} = window.__layoutModules;
        await alertStore.loadAlerts(["computer"]);
        return Object.values(alertStore.cachedAlerts("computer")).map(row=>row.title);
      });
      expect(await alertTitles(other)).toContain("HiddenOnly alert");
      expect(await alertTitles(page)).toEqual([]);
      expect(await openId(page)).toBe("default");
      await clean(page);
      await page.reload();
      await boot(page,basePath);
      expect(await openId(page)).toBe("default");
      await clean(page);
      await other.reload();
      await boot(other,basePath);
      expect(await openId(other)).toBe(work);
      await clean(other);
      const agent = other.locator('#inbox-list .conversation-row[data-kind="chat"] .conversation-name').first();
      await agent.click();
      await other.getByText("HiddenOnly incoming", {exact:true}).first().waitFor();
      await other.locator("[data-alert-text]").filter({hasText:"HiddenOnly question"}).first().waitFor({state:"attached"});
      await clean(other);
      await other.evaluate(() => {
        const anchor = document.querySelector('[data-space-id="default"]');
        const popover = window.__layoutModules.popover.openComposerPopover({
          anchor, label:"File details", html:"HiddenOnly attachment",
        });
        popover.close();
        window.watch = "HiddenOnly";
        document.querySelector('[data-space-id="default"]').click();
        window.audit();
      });
      await expect.poll(() => openId(other)).toBe("default");
      await clean(other);
      expect(new URL(other.url()).hash).toBe("#/inbox");
      await other.close();
      for (const hash of ["#/account/settings/devices","#/account/settings/new-work","#/account/settings/voice-agent",
        "#/account/settings/notifications","#/account/settings/archive","#/account/settings/environments","#/account/settings/insights",
        "#/device/computer/settings/projects","#/device/computer/overview","#/device/computer/project/p0",
        "#/device/computer/project/p0?agent=a0","#/device/computer/project/p0/settings/workspaces",
        "#/device/computer/project/p0/workspace/wp0/changes","#/device/computer/project/p0/workspace/wp0/files",
        "#/device/computer/project/p0/tasks/taskp0","#/device/computer/project/p0/settings/general"]) await route(page,hash);
      await page.locator("#project-space").first().waitFor({state:"attached"});
      await page.evaluate(async work => {
        const {cache}=window.__layoutModules;
        const address={deviceId:"computer",entityId:"",kind:"projects"};
        const projects=(await cache.readCached(address)).value;
        projects[0].space_id=work;
        await cache.writeCached(address,projects);
      },work);
      await page.waitForFunction(() => location.hash === "#/inbox");
      expect(await page.locator("body").textContent()).not.toContain("PublicOnly");
      await clean(page);
    }, viewport);
  },60_000);
}

for (const [screen, viewport] of Object.entries({phone:{width:390,height:844,hasTouch:true},desktop:{width:1366,height:860}})) {
  it.runIf(process.env.BUILD_LAYOUT_SCREENSHOTS)(`captures the space controls on ${screen}`, async () => {
    for (const count of [1, 15, 3]) await session.withPage(async ({page,basePath}) => {
      await page.emulateMedia({reducedMotion:"reduce"});
      await boot(page,basePath,true,count);
      await groupInboxBy(page,"projects");
      await page.locator("[data-new-space]").waitFor();
      async function shots(name) {
        await page.mouse.move(0,0);
        for (const theme of ["light","dark"]) {
          await page.evaluate(async theme => {
            window.__layoutModules.theme.applyTheme(theme);
            await document.fonts.ready;
            await new Promise(requestAnimationFrame);
          },theme);
          await captureLayout(page,`${screen}-${theme}-${name}.png`);
        }
      }
      await shots("bar-"+count);
      if (count !== 3) return;
      await page.locator("[data-new-space]").click();
      await page.getByLabel("Space name").fill("Research");
      await shots("dialog");
      await page.keyboard.press("Escape");
      await page.locator(".space-dialog").waitFor({state:"detached"});
      await page.locator(`[data-space-id="${work}"]`).click({button:"right"});
      await page.locator(".space-menu").waitFor();
      await shots("menu");
      await page.getByRole("menuitem",{name:"Delete"}).click();
      await page.locator("#confirm-scrim").waitFor();
      await shots("delete");
      await page.keyboard.press("Escape");
      await route(page,"#/device/computer/project/p0/settings/general");
      await page.locator("#project-space").waitFor();
      await shots("project");
    },viewport);
  }, 90_000);
}

it("switches for project activity over a page and replaces both on a remote move", async () => {
  await session.withPage(async ({page,basePath}) => {
    await boot(page, basePath, true);
    await route(page,"#/device/computer/project/p0");
    await page.evaluate(() => { location.hash = "#/device/computer/projects/p1"; });
    await page.locator("[data-dashboard-title]").waitFor();
    await expect.poll(() => openId(page)).toBe(work);
    await clean(page);
    await page.evaluate(async () => {
      const {cache} = window.__layoutModules;
      const address = {deviceId:"computer",entityId:"",kind:"projects"};
      const projects = (await cache.readCached(address)).value;
      delete projects[1].space_id;
      await cache.writeCached(address,projects);
    });
    await page.waitForFunction(() => location.hash === "#/inbox");
    expect(await openId(page)).toBe(work);
    expect(await page.locator("[data-dashboard-title]").count()).toBe(0);
  });
},30_000);

it("does not mount a workspace under another project's URL", async () => {
  await session.withPage(async ({page,basePath}) => {
    await boot(page,basePath,true);
    await page.evaluate(() => { location.hash = "#/device/computer/project/p0/workspace/wp1/changes"; });
    await page.waitForFunction(() => location.hash === "#/inbox");
    expect(await openId(page)).toBe("default");
    await clean(page);
  });
},30_000);

it("leaves another project's chat, draft and notices in place when a project is deleted", async () => {
  await session.withPage(async ({page,basePath}) => {
    await boot(page,basePath,true);
    await page.evaluate(async () => {
      const {cache} = window.__layoutModules;
      const address = {deviceId:"computer",entityId:"",kind:"projects"};
      const projects = (await cache.readCached(address)).value;
      await cache.writeCached(address,[...projects,{id:"gone",project_id:"gone",name:"Going away"}]);
    });
    await page.waitForFunction(() => window.__layoutModules.view.projectSpace("computer","gone"));
    await groupInboxBy(page,"projects");
    await page.locator(inboxTaskSelector("taskp0")).first().click();
    const draft = page.locator("[data-task-composer] textarea");
    await draft.fill("Keep this unsent reply");
    await page.evaluate(async () => {
      const {cache,notices,noticeScope} = window.__layoutModules;
      notices.notifyError("Keep this notice");
      window.afterDelete = noticeScope.spaceErrorNotice();
      const address = {deviceId:"computer",entityId:"",kind:"projects"};
      const projects = (await cache.readCached(address)).value;
      await cache.writeCached(address,projects.filter(project => project.id !== "gone"));
    });
    await page.waitForFunction(() => !window.__layoutModules.view.projectSpace("computer","gone"));
    await page.evaluate(() => window.afterDelete("Refresh failed"));
    expect(await draft.count()).toBe(1);
    expect(await draft.inputValue()).toBe("Keep this unsent reply");
    expect(await page.locator("#notices").innerText()).toContain("Keep this notice");
    expect(await page.locator("#notices").innerText()).toContain("Refresh failed");
  },{width:1440,height:900});
},30_000);

it("leaves missing projects on direct links, Back and Forward without opening stale settings", async () => {
  await session.withPage(async ({page,basePath}) => {
    await boot(page,basePath,true);
    const missing = "#/device/computer/project/p1/settings/general";
    await page.evaluate(async missing => {
      const {cache} = window.__layoutModules;
      const address = {deviceId:"computer",entityId:"",kind:"projects"};
      const projects = (await cache.readCached(address)).value;
      await cache.writeCached(address,projects.slice(0,1));
      history.replaceState(null,"",missing);
      history.pushState(null,"","#/account/settings/appearance");
    },missing);
    await page.waitForFunction(() => !window.__layoutModules.view.projectSpace("computer","p1"));
    await page.evaluate(() => history.back());
    await page.waitForFunction(() => location.hash === "#/inbox");
    await clean(page);
    await page.evaluate(missing => {
      history.pushState(null,"","#/account/settings/appearance");
      history.pushState(null,"",missing);
      history.back();
    },missing);
    await page.waitForFunction(() => location.hash === "#/account/settings/appearance");
    await page.evaluate(() => history.forward());
    await page.waitForFunction(() => location.hash === "#/inbox");
    await clean(page);
    await page.evaluate(missing => {location.hash=missing;},missing);
    await page.waitForFunction(() => location.hash === "#/inbox");
    expect(await openId(page)).toBe("default");
    await clean(page);
  },{width:1440,height:900});
},30_000);

it("settles a missing link during an unchanged projects write without broadcasting a space change", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await boot(page, basePath, true);
    await page.evaluate(async () => {
      const { cache, app, view } = window.__layoutModules;
      const address = { deviceId: "computer", entityId: "", kind: "projects" };
      const projects = (await cache.readCached(address)).value;
      window.spaceEvents = [];
      view.subscribeSpaceView(event => window.spaceEvents.push(event));
      await cache.writeCached(address, projects);
      await app.go({ name: "project", deviceId: "computer", projectId: "missing" });
    });
    await page.waitForFunction(() => location.hash === "#/inbox" && !document.body.innerText.includes("Opening project…"));
    expect(await page.evaluate(() => window.spaceEvents)).toEqual([]);
    await clean(page);
  });
}, 30_000);

it("opens a newly cached project even before the feed delivers its new list", async () => {
  await session.withPage(async ({page,basePath}) => {
    await boot(page,basePath,true);
    await page.evaluate(async work => {
      const {cache,app} = window.__layoutModules;
      const address = {deviceId:"computer",entityId:"",kind:"projects"};
      const projects = (await cache.readCached(address)).value;
      const project = { ...projects[1],id:"fresh",project_id:"fresh",projectKey:"computer/fresh",space_id:work };
      await cache.writeCached(address,[...projects,project]);
      await app.go({ name:"project", deviceId:"computer", projectId:"fresh" });
    },work);
    await expect.poll(() => openId(page)).toBe(work);
    expect(new URL(page.url()).hash).toContain("/project/fresh");
    await clean(page);
  });
},30_000);

const general = "#/device/computer/project/p0/settings/general";
const deviceGeneral = "#/device/computer/settings/projects/p0";
const desktop = {width:1440,height:900};

async function moveSetup(page, basePath, hash, mode = "two") {
  await boot(page,basePath,true);
  await page.evaluate(mode => {
    window.watch = "";
    window.__layoutModules.layout.setLayoutPreference(mode);
    const {cache,store} = window.__layoutModules;
    window.move = async (deviceId, project, space) => {
      const address = {deviceId,entityId:"",kind:"projects"};
      const projects = (await cache.readCached(address)).value;
      projects.find(row => row.id === project).space_id = space;
      await cache.writeCached(address,projects);
    };
    store.bindSpaces({assign: (...args) => window.move(...args)});
  },mode);
  await page.locator('#inbox-list .conversation-row[data-kind="chat"] .conversation-name').first().click();
  await page.locator(".thread-composer textarea").waitFor({state:"attached"});
  await route(page,hash);
  await page.locator("#project-space").waitFor();
  await page.locator("#psproject").fill("Unfinished name");
}

for (const hash of [general,deviceGeneral]) {
  it("keeps General and the chat through a move and back at " + hash, async () => {
    await session.withPage(async ({page,basePath}) => {
      await moveSetup(page,basePath,hash);
      await page.locator(".thread-composer textarea").fill("Unsent message");
      await page.evaluate(() => {
        window.chat = document.querySelector(".thread-composer textarea");
        window.nameField = document.querySelector("#psproject");
      });
      for (const id of [work,"default"]) {
        await page.locator("#project-space").selectOption(id);
        await page.waitForFunction(id => window.__layoutModules.view.projectSpace("computer","p0") === id,id);
        expect(await openId(page)).toBe(id);
        expect(new URL(page.url()).hash).toBe(hash);
        expect(await page.evaluate(() => window.nameField.isConnected && window.chat?.isConnected)).toBe(true);
        expect(await page.locator(".thread-composer textarea").inputValue()).toBe("Unsent message");
        expect(await page.locator("#psproject").inputValue()).toBe("Unfinished name");
      }
    },desktop);
  },30_000);
}

it("can switch on Inbox after another window moves the open project", async () => {
  await session.withPage(async ({page,basePath}) => {
    await moveSetup(page,basePath,general,"one");
    await page.evaluate(id=>window.move("computer","p0",id),work);
    await page.waitForFunction(() => location.hash === "#/inbox");
    expect(await openId(page)).toBe("default");
    await page.locator("#root .shell-stub").waitFor();
    expect(await page.locator("#inbox-rail[inert]").count()).toBe(0);
    await page.locator(`[data-space-id="${work}"]`).click();
    await page.locator("#inbox-list .conversation-row").first().waitFor();
    await expect.poll(()=>openId(page)).toBe(work);
    await page.locator('[data-space-id="default"]').click();
    await expect.poll(()=>openId(page)).toBe("default");
  },desktop);
},30_000);

it("keeps Device settings usable but releases a different project's chat", async () => {
  await session.withPage(async ({page,basePath}) => {
    await moveSetup(page,basePath,deviceGeneral);
    await page.evaluate(async () => {
      const {cache} = window.__layoutModules;
      const address = {deviceId:"computer",entityId:"",kind:"projects"};
      const projects = (await cache.readCached(address)).value;
      delete projects[1].space_id;
      await cache.writeCached(address,projects);
    });
    await page.waitForFunction(() => window.__layoutModules.view.projectSpace("computer","p1") === "default");
    await route(page,"#/device/computer/settings/projects/p1");
    await page.waitForFunction(() => document.querySelector("#psproject")?.value.includes("HiddenOnly"));
    await page.locator("#project-space").selectOption(work);
    await page.waitForFunction(id => window.__layoutModules.view.projectSpace("computer","p1") === id,work);
    expect(await openId(page)).toBe(work);
    expect(await page.locator("#agent-rail").textContent()).not.toContain("PublicOnly");
    await page.locator("#psproject").fill("Still editable");
    expect(await page.locator("#project-space").inputValue()).toBe(work);
  },desktop);
},30_000);

it("leaves the page and drafts alone on rejection and ignores a late success after navigation", async () => {
  await session.withPage(async ({page,basePath}) => {
    await moveSetup(page,basePath,general);
    await page.evaluate(() => {
      const move = window.move;
      window.move = async (...args) => {
        window.move = (...args) => new Promise(resolve => { window.finish = () => resolve(move(...args)); });
        throw new Error("Move refused");
      };
    });
    await page.locator("#project-space").selectOption(work);
    await page.getByText("Move refused").waitFor();
    expect(await openId(page)).toBe("default");
    expect(await page.locator("#project-space").inputValue()).toBe("default");
    expect(await page.locator("#psproject").inputValue()).toBe("Unfinished name");
    await page.locator("#project-space").selectOption(work);
    const hash = "#/account/settings/appearance";
    await route(page,hash);
    await page.evaluate(() => window.finish());
    await page.waitForFunction(id => window.__layoutModules.view.projectSpace("computer","p0") === id,work);
    expect(await openId(page)).toBe("default");
    expect(new URL(page.url()).hash).toBe(hash);
  },desktop);
},30_000);

it("finishes the move even if a space observer or outgoing chat listener throws", async () => {
  await session.withPage(async ({page,basePath}) => {
    await moveSetup(page,basePath,general,"one");
    await page.evaluate(() => {
      const {conversation,layout,view,store} = window.__layoutModules;
      window.failures = [];
      const fail = name => () => {
        window.failures.push(name);
        throw new Error("broken " + name);
      };
      conversation.subscribeConversation(fail("chat"));
      view.subscribeSpaceView(fail("view"));
      store.subscribeSpaces(fail("selection"));
      layout.subscribeLayout(fail("layout"));
    });
    await page.evaluate(id=>window.move("computer","p0",id),work);
    await page.waitForFunction(() => location.hash === "#/inbox");
    await page.locator("#root .shell-stub").waitFor({state:"attached"});
    await show(page);
    await page.locator(`[data-space-id="${work}"]`).click();
    await page.locator("#inbox-list .conversation-row").first().waitFor();
    expect(await page.evaluate(() => window.failures)).toEqual(expect.arrayContaining(["chat","view","selection","layout"]));
  },desktop);
},30_000);

it("follows after another of the project's chats is chosen while the move saves", async () => {
  await session.withPage(async ({page,basePath}) => {
    await moveSetup(page,basePath,general);
    await page.evaluate(() => {
      const move = window.move;
      window.move = (...args) => new Promise(resolve => { window.finish = () => resolve(move(...args)); });
    });
    await page.locator("#project-space").selectOption(work);
    await page.evaluate(() => window.__layoutModules.app.replaceChatSelection({agent:"a0"}));
    expect(new URL(page.url()).hash).not.toBe(general);
    await page.evaluate(() => window.finish());
    await page.waitForFunction(id => window.__layoutModules.view.projectSpace("computer","p0") === id,work);
    expect(await openId(page)).toBe(work);
    expect(new URL(page.url()).hash).toContain("/project/p0/settings/general");
    expect(await page.locator("#psproject").inputValue()).toBe("Unfinished name");
  },desktop);
},30_000);

it("switches only the window that moved the project", async () => {
  await session.withPage(async ({page,basePath}) => {
    await moveSetup(page,basePath,general);
    const other = await page.context().newPage();
    await other.goto(new URL(basePath + "src/styles.css",page.url()).href);
    await boot(other,basePath);
    await other.evaluate(() => { window.watch = ""; });
    await route(other,general);
    await other.locator("#project-space").waitFor();
    await page.locator("#project-space").selectOption(work);
    await expect.poll(() => openId(page)).toBe(work);
    expect(new URL(page.url()).hash).toBe(general);
    await other.waitForFunction(() => location.hash === "#/inbox");
    expect(await openId(other)).toBe("default");
    await show(other);
    await other.locator(`[data-space-id="${work}"]`).click();
    await expect.poll(() => openId(other)).toBe(work);
    await other.locator("#inbox-list .conversation-row").first().waitFor();
  },desktop);
},30_000);

it("returns a single panel to its list when Device settings moves another project than its chat's", async () => {
  await session.withPage(async ({page,basePath}) => {
    await moveSetup(page,basePath,deviceGeneral,"one");
    await page.evaluate(async () => {
      const {cache} = window.__layoutModules;
      const address = {deviceId:"computer",entityId:"",kind:"projects"};
      const projects = (await cache.readCached(address)).value;
      await cache.writeCached(address,[...projects,{...projects[0],id:"p2",project_id:"p2",projectKey:"computer/p2",name:"Third project"}]);
    });
    await page.waitForFunction(() => window.__layoutModules.view.projectSpace("computer","p2") === "default");
    await page.evaluate(() => window.__layoutModules.shell.openChatRoute({name:"project",deviceId:"computer",projectId:"p2",agent:"a2"}));
    expect(await page.evaluate(() => window.__layoutModules.layout.layoutState().face)).toBe("detail");
    await page.locator("#project-space").selectOption(work);
    await expect.poll(() => openId(page)).toBe(work);
    expect(new URL(page.url()).hash).toBe(deviceGeneral);
    expect(await page.evaluate(() => window.__layoutModules.layout.layoutState().face)).toBe("list");
    await show(page);
    await page.locator('[data-space-id="default"]').click();
    await expect.poll(() => openId(page)).toBe("default");
  },desktop);
},30_000);
