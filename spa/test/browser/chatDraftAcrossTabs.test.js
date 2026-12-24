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

const recoveryModules = { ...modules, queue: "test/draftQueueFixture.js" };
const pauseDraftReads = {
  name: "pause-one-tab-draft-reads",
  transform(source, id) {
    if (!id.endsWith("/src/core/localUiStore.js")) return;
    const paused = source.replace(/export async function readUiRecord\(address\b.*\) \{$/m,
      "$& await globalThis.pauseDraftRead?.(address);");
    if (paused === source) throw new Error("readUiRecord changed: draft reads would not pause");
    return paused;
  },
};

async function openRecoveryView(page, basePath, { outcome, holdRecovery, sends }) {
  await loadBrowserModules(page, recoveryModules, basePath);
  await page.evaluate(async ({ identity, outcome, holdRecovery, sends }) => {
    const { chat, queue } = window.__layoutModules;
    const wire = Promise.withResolvers();
    const transport = queue.draftWriteQueue({
      deviceId: "two-tabs", methods: ["thread.post"],
      async onWrite() {
        await wire.promise;
        if (outcome === "refused") throw Object.assign(new Error("Refused"), { retryable: false });
      },
    });
    const field = document.body.appendChild(document.createElement("textarea"));
    field.id = "draft";
    let held = holdRecovery;
    const listeners = new Set();
    const writeOperations = {
      ...transport.service,
      readOperations: () => transport.service.readOperations().filter(row => !held || row.state !== "failed"),
      subscribe(listener) {
        listeners.add(listener);
        const stop = transport.service.subscribe(listener);
        return () => { listeners.delete(listener); stop(); };
      },
    };
    const repository = chat.createChatRepository({ scope: { deviceId: "two-tabs" }, call: transport.submit, writeOperations });
    const controller = repository.controller(identity);
    controller.subscribe(() => { field.value = controller.readDraft().body; });
    field.oninput = () => controller.writeDraft({ body: field.value });
    window.recoveryFixture = {
      transport, controller, address: repository.draftAddress(identity),
      release() { held = false; for (const listener of listeners) listener(); },
      releaseWire: wire.resolve,
    };
    if (sends) await transport.bind();
  }, { identity, outcome, holdRecovery, sends });
}

it.each([
  ["refused", "together"],
  ["accepted then failed", "together"],
  ["refused", "after editing"],
  ["accepted then failed", "after deleting"],
])("restores a %s send once when two tabs recover %s", async (outcome, order) => {
  await withLayoutPage(async ({ page: first, basePath }) => {
    await openRecoveryView(first, basePath, { outcome, sends: true });
    await first.evaluate(file => window.recoveryFixture.controller.writeDraft({ body: "restore once", attachments: [file] }), FILE);
    await first.waitForFunction(() => document.querySelector("#draft").value === "restore once");
    const second = await first.context().newPage();
    await second.goto(first.url());
    await openRecoveryView(second, basePath, { outcome, holdRecovery: order !== "together" });
    await second.waitForFunction(() => document.querySelector("#draft").value === "restore once");

    await first.evaluate(outcome => {
      const fixture = window.recoveryFixture;
      const { controller, transport } = fixture;
      const { body, attachments } = controller.readDraft();
      const submission = controller.captureSubmission({ body, attachments: attachments.map(file => file.descriptor) });
      fixture.posted = controller.post(submission).catch(error => {
        if (outcome !== "refused") throw error;
        controller.restoreRejected(submission, error);
      }).then(reply => {
        if (reply) transport.confirm(submission.operationId, {
          state: "failed", effect: "unapplied", error: { code: "refused", message: "Refused after acceptance" },
        });
      });
    }, outcome);
    const readCachedDraft = page => page.evaluate(async () => {
      const { store } = window.__layoutModules;
      const { address } = window.recoveryFixture;
      const held = (await store.readUiRecord(address))?.value;
      return { body: held?.body, visible: document.querySelector("#draft").value,
        paths: held?.attachments.map(file => file.descriptor.path) };
    });
    const waitForDraft = (page, body, paths) => expect.poll(() => readCachedDraft(page), { timeout: 8_000 })
      .toEqual({ body, visible: body, paths });
    await waitForDraft(first, "", []);
    await waitForDraft(second, "", []);
    if (order !== "together") {
      await second.evaluate(() => {
        const gate = Promise.withResolvers();
        window.pauseDraftRead = address => address.kind === "ui-draft" && address.entityId === "chat-two-tabs" ? gate.promise : undefined;
        window.recoveryFixture.unpauseDraftRead = gate.resolve;
      });
    }
    await first.evaluate(() => {
      window.recoveryFixture.releaseWire();
      return window.recoveryFixture.posted;
    });
    await waitForDraft(first, "restore once", [FILE.descriptor.path]);
    await first.waitForFunction(() => window.recoveryFixture.controller.recoveries().some(row => row.status === "rejected"));

    let body = "restore once", files = [FILE.descriptor.path];
    if (order === "after editing") {
      body = "edited after recovery";
      await first.locator("#draft").fill(body);
    } else if (order === "after deleting") {
      body = "";
      files = [];
      await first.evaluate(() => window.recoveryFixture.controller.writeDraft({ body: "", attachments: [] }));
    }
    await waitForDraft(first, body, files);
    if (order !== "together") expect(await second.locator("#draft").inputValue()).toBe("");
    await second.evaluate(() => {
      window.recoveryFixture.release();
      window.recoveryFixture.unpauseDraftRead?.();
      window.recoveryFixture.controller.announceCapabilityChange();
    });
    await second.waitForFunction(() => window.recoveryFixture.controller.recoveries().some(row => row.status === "rejected"));
    await waitForDraft(second, body, files);
    // Flush any restore scheduled by the second tab before checking both views.
    await second.evaluate(async () => {
      const { controller } = window.recoveryFixture;
      await new Promise(resolve => {
        const stop = controller.subscribe(() => { stop(); resolve(); });
        controller.announceCapabilityChange();
      });
    });
    await waitForDraft(second, body, files);
    await waitForDraft(first, body, files);
    expect(await first.evaluate(() => window.recoveryFixture.transport.raws.length)).toBe(1);
  }, { moduleGroups: [Object.values(recoveryModules)], plugins: [pauseDraftReads] });
}, 55_000);
