import { expect, it } from "vitest";
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { waitForAsync } from "./asyncPageWait.mjs";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const liveDevice = { ...deviceShim, load: (id) => deviceShim.load(id)?.replace("deviceSession=()=>null", "deviceSession=()=>window.__liveSession || null") };

it("paints a carried task comment from cache and only reads for a link", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main id="task"></main>', {
      basePath, styles: `@import url("${basePath}src/styles/tasks.css"); body{display:block}`,
    });
    await loadBrowserModules(page, { cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js" }, basePath, { timeoutMs: 45_000 });
    await page.evaluate(async (fixture) => {
      const { cache, taskPage } = window.__layoutModules;
      const task = fixture.result.task;
      const initial = { type: "comment", id: "tc-initial", body: "First cached comment", author: task.assignee, created_at: "2026-10-07T12:00:00Z" };
      const carried = { ...initial, id: "tc-carried", body: "Carried comment on a slow link" };
      const linked = { ...initial, id: "tc-linked", body: "Link-only comment on a slow link" };
      const resource = `/v2/tasks/${task.id}/timeline?include=task`;
      const state = { reads: 0 };
      const listeners = new Set();
      window.__liveTask = state;
      state.cursor = async () => (await cache.readTaskRecord("dev-1", "proj-1", task.id))?.liveTaskTimeline?.cursor;
      window.__liveSession = {
        onPush(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        watchStream: {
          binding: "binding", databaseId: "database", carriedData: true,
          async request(path, method) {
            if (method === "PUT") { state.watch = path.split("/").pop(); return { read: resource }; }
            if (method === "DELETE") return null;
            state.reads += 1;
            if (state.reads === 1) return { task, items: [initial], sync_cursor: "before" };
            await new Promise((resolve) => setTimeout(resolve, 140));
            return { task, items: [initial, carried, linked], sync_cursor: "after-link" };
          },
        },
      };
      state.deliver = async (hasData) => {
        state.sent = performance.now();
        const data = hasData ? { before: "before", after: "after", data: { task, items: [carried], removed: [] } } : {};
        for (const listener of listeners) await listener({ type: "changed", resource, subscription: state.watch, ...data });
      };
      await cache.writeTaskRecord("dev-1", "proj-1", task.id, { task, timeline: [initial] });
      state.mount = taskPage.mountTaskPage(document.querySelector("#task"), {
        deviceId: "dev-1", projectId: "proj-1", taskId: task.id, projectKey: "dev-1/proj-1",
        feed: () => ({ projects: [{ id: "proj-1", name: "Build", projectKey: "dev-1/proj-1" },], workspaces: [], items: [] }),
        callRpc: () => new Promise(() => {}), catalog: () => ({ providers: [] }), refreshCatalog: () => Promise.resolve({ providers: [] }), navigate: () => {},
      });
    }, answer);
    await waitForAsync(page, async () => (await window.__liveTask.cursor()) === "before");
    await page.evaluate(() => window.__liveTask.deliver(true));
    await page.getByText("Carried comment on a slow link", { exact: true }).waitFor();
    const carried = await page.evaluate(() => ({ reads: window.__liveTask.reads, ms: performance.now() - window.__liveTask.sent }));
    expect(carried.reads).toBe(1);
    await page.evaluate(() => window.__liveTask.deliver(false));
    await page.getByText("Link-only comment on a slow link", { exact: true }).waitFor();
    const linked = await page.evaluate(() => ({ reads: window.__liveTask.reads, ms: performance.now() - window.__liveTask.sent }));
    expect(linked.reads).toBe(2);
    console.info(`application event task paint: carried ${carried.ms.toFixed(1)} ms, link ${linked.ms.toFixed(1)} ms with a 140 ms simulated read`);
    await page.evaluate(() => window.__liveTask.mount.dispose());
  }, { plugins: [liveDevice] });
}, 75_000);
