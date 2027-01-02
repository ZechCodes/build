import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";

it("paints a small agent reply without a read and pages earlier after an expired cursor", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, shellHtml("mobile"), { basePath, styles: SHELL_STYLES });
    await loadBrowserModules(page, {
      app: "src/app.js", rail: "src/core/agentRail.js", cache: "src/core/localCache.js",
      events: "src/core/changeEvents.js", feed: "src/core/taskFeed.js", live: "src/core/liveProjectedView.js",
      ...hostedLayoutModule,
    }, basePath, { timeoutMs: 45_000 });
    await page.evaluate(standHostedLayout);
    await page.evaluate(async () => {
      const { app, rail, cache, events, feed, live } = window.__layoutModules;
      const [deviceId, entityId, projectId, agentId, threadId] = ["fixture", "owner", "project", "agent", "thread"];
      const resource = "/v2/threads/thread/messages";
      const address = { deviceId, entityId, kind: "thread", sub: agentId };
      const message = (position, body) => ({ id: `m${position}`, position: String(position), updated_position: String(position), author: "agent", body });
      const legacy = ({ id, position, body }) => ({ type: "message", data: { id, sequence: Number(position), role: "agent", body } });
      const initial = message(1, "Cached reply before sleep");
      const carried = message(2, "Small reply carried in the event");
      const fresh = Array.from({ length: 50 }, (_row, i) => message(i + 2, `Fresh tail reply ${i + 2}`));
      const flags = { reads: 0, pages: [], expired: false };
      const agent = { id: agentId, thread_id: threadId, conversation_id: agentId, thread_generation_revision: 1,
        ordinal: 1, topic: "Live reply", provider: "codex_app_server", state: "idle", unread_count: 0 };
      app.App.devices = [{ id: deviceId, name: "Bridge fixture" }];
      app.App.selectedDeviceId = deviceId;
      await events.greetBridge(async () => ({ api_version: "3.24.0", capabilities: [], push_events: false }), { deviceId });
      await cache.writeCached({ deviceId, entityId, kind: "row" }, { kind: "project", entity_id: entityId, project_id: projectId, agents: [agent] });
      await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, [{ id: projectId, name: "Fixture project" }]);
      await cache.writeCached(address, { items: [legacy(initial)], olderItemsRemain: false, deliveredSequence: 1, thread_id: threadId,
        thread_generation_revision: 1, v2Messages: { databaseId: "db", resource, cursor: "c1" } });
      await feed.startFeed();
      const mounted = rail.mountAgentRail(document.querySelector("#agent-rail"), {
        kind: "project", deviceId, entityId, projectId, openAgentId: agentId, hosted: true,
        async call(method, params) {
          if (method !== "thread.page") return {};
          flags.pages.push(params);
          return params.before_sequence
            ? { items: [legacy(message(1, "Earlier retained reply"))], thread_id: threadId, thread_generation_revision: 1, has_more: false }
            : flags.expired ? { items: fresh.map(legacy), thread_id: threadId, thread_generation_revision: 1, thread_last_sequence: 51, has_more: true }
            : { items: [legacy(initial)], thread_id: threadId, thread_generation_revision: 1, thread_last_sequence: 1, has_more: false };
        },
      });
      const watch = live.followProjectedView({
        address, threadId, active: () => true,
        session: {
          onPush(listener) { flags.emit = listener; return () => {}; },
          watchStream: {
            binding: "binding", databaseId: "db", carriedData: true,
            async request(path, method) {
              if (method === "PUT") { flags.id = path.split("/").at(-1); return { read: resource }; }
              if (method === "DELETE") return null;
              flags.reads += 1;
              if (!flags.expired) return { items: [initial], change_cursor: "c1" };
              await new Promise((resolve) => setTimeout(resolve, 140));
              if (path.includes("changed_since=")) throw Object.assign(new Error("expired"), { httpStatus: 410 });
              return { items: fresh,
                change_cursor: "fresh", next_cursor: "older", history_start_sequence: 1, thread_generation_revision: 1 };
            },
          },
        },
      });
      await watch.ready;
      window.__liveThread = {
        flags, close() { watch.dispose(); mounted.dispose(); },
        deliver(expired) {
          flags.expired = expired;
          flags.sent = performance.now();
          return flags.emit({ type: "changed", resource, subscription: flags.id, ...(expired ? {}
            : { before: "c1", after: "c2", data: { items: [carried], removed: [] } }) });
        },
      };
    });
    await page.getByText("Cached reply before sleep", { exact: true }).waitFor();
    await page.evaluate(() => window.__liveThread.deliver(false));
    await page.getByText("Small reply carried in the event", { exact: true }).waitFor();
    const carried = await page.evaluate(() => ({ reads: window.__liveThread.flags.reads, ms: performance.now() - window.__liveThread.flags.sent }));
    expect(carried.reads).toBe(1);
    await page.evaluate(() => window.__liveThread.deliver(true));
    await page.getByText("Fresh tail reply 51", { exact: true }).waitFor();
    const earlier = page.getByRole("button", { name: "Show earlier messages" });
    await earlier.waitFor();
    await earlier.press("Enter");
    await page.getByText("Earlier retained reply", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.__liveThread.flags.pages.some(({ before_sequence }) => before_sequence === 2))).toBe(true);
    console.info(`application event agent reply paint: ${carried.ms.toFixed(1)} ms with no follow-up read`);
    await page.evaluate(() => window.__liveThread.close());
  }, { width: 390, height: 844 });
}, 75_000);
