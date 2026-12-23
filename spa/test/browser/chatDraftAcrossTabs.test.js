import { expect, it } from "vitest";
import { loadBrowserModules, withLayoutPage } from "./layoutHarness.mjs";

const modules = { chat: "src/core/chatRepository.js", store: "src/core/localUiStore.js" };
const identity = { entityId: "run-two-tabs", agentId: "agent-two-tabs", conversationId: "chat-two-tabs" };
const FILE = { name: "sent.txt", size: 8, mime: "text/plain", status: "ready", error: "",
  descriptor: { name: "sent.txt", path: "uploads/sent.txt", mime: "text/plain", size: 8 } };

async function openDraft(page, basePath, waiting = false) {
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(({ identity, waiting }) => {
    const { chat } = window.__layoutModules;
    const field = document.body.appendChild(document.createElement("textarea"));
    field.id = "draft";
    window.posts = [];
    const repository = chat.createChatRepository({
      scope: { deviceId: "two-tabs" },
      call: async (method, params) => { if (method === "thread.post") window.posts.push(params); return {}; },
    });
    const controller = repository.controller(identity);
    window.draftFixture = { repository, controller };
    controller.subscribe(() => { field.value = controller.readDraft().body; });
    field.oninput = () => controller.writeDraft({ body: field.value });
    if (waiting) {
      // Follow the same debounced save path, with the flush under the test's
      // control so a slow browser cannot commit the join before the other tab sends.
      const schedule = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => {
        if (delay === 180) window.draftSaveQueued = true;
        return schedule(callback, delay === 180 ? 60_000 : delay, ...args);
      };
      field.value = controller.joinDraft("waiting words").body;
    }
  }, { identity, waiting });
}

it.each([
  ["without leaving the tab", false],
  ["across reload", true],
])("keeps a waiting tab's edits %s after the other Chromium tab sends its draft", async (_mode, reload) => {
  await withLayoutPage(async ({ page: sending, basePath }) => {
    await openDraft(sending, basePath);
    await sending.evaluate(file => window.draftFixture.controller.writeDraft({ body: "earlier", attachments: [file] }), FILE);
    await sending.waitForFunction(() => document.querySelector("#draft").value === "earlier");

    const waiting = await sending.context().newPage();
    await waiting.goto(sending.url());
    await openDraft(waiting, basePath, true);
    await waiting.waitForFunction(() => window.draftSaveQueued);
    await sending.evaluate(async () => {
      const { controller } = window.draftFixture;
      const { body, attachments } = controller.readDraft();
      await controller.post(controller.captureSubmission({ body, attachments: attachments.map(file => file.descriptor) }));
    });
    await sending.waitForFunction(() => document.querySelector("#draft").value === "");
    const waitingField = waiting.locator("#draft");
    await waitingField.fill(`${await waitingField.inputValue()} edited`);
    if (reload) {
      await waiting.reload();
      await openDraft(waiting, basePath);
    } else {
      await waiting.evaluate(() => window.draftFixture.controller.announceCapabilityChange());
    }

    for (const page of [sending, waiting]) {
      await page.waitForFunction(() => document.querySelector("#draft").value === "waiting words edited");
      expect(await page.evaluate(() => window.draftFixture.controller.readDraft().attachments)).toEqual([]);
    }
    expect(await sending.evaluate(() => window.posts)).toEqual([
      expect.objectContaining({ body: "earlier", attachments: [FILE.descriptor] }),
    ]);
    expect(await waiting.evaluate(() => window.posts)).toEqual([]);
  }, { moduleGroups: [Object.values(modules)] });
}, 45_000);
