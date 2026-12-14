// The webhook settings panel for one device, or one project on it. It paints
// only from the cache (webhookCache.js) and draws nothing until the device's
// bridge has advertised webhooks.v1. Pulls and pushes write the cache; the
// panel hears the write and repaints. Agents register hooks; people here can
// read them, delete them, get a first credential and rotate it. A hook from a
// replaced pairing is read-only history.
import { confirmAction } from "./confirm.js";
import { subscribeCache } from "./localCache.js";
import { retainMarkup } from "./retainedMarkup.js";
import {
  readCalls, readInventory, readWebhookSupport, writeCallsPage, writeHookCredential, writeInventoryPage,
} from "./webhookCache.js";
import { onWebhooksChanged, touchesScope } from "./webhookEvents.js";
import { callsPageOf, inventoryPageOf } from "./webhookModel.js";
import { deleteConfirmation, isEditable, webhookPanelHtml } from "./webhookRender.js";
import { openRotateDialog } from "./webhookRotateDialog.js";

const LIST_LIMIT = 50;
const CALLS_LIMIT = 20;

/** Pull pages for one list. A first page (cursor null) starts a new
 *  generation, so a reply to an older first page is dropped. A stale cursor
 *  (`conflict`) restarts from the first page. */
function createPager({ live, request, accept, write }) {
  let generation = 0;
  async function pull(cursor = null) {
    const asked = cursor === null ? ++generation : generation;
    const stale = () => !live() || asked !== generation;
    try {
      const result = await request(cursor);
      if (stale()) return;
      const page = accept(result);
      if (page) await write(page, cursor);
    } catch (error) {
      if (stale() || cursor === null) return;
      if (error?.code === "conflict") return pull(null);
      throw error;
    }
  }
  return pull;
}

export function mountWebhookSettings(host, {
  context, projectId = null, overlay = document.body, framed = false, unsupportedHtml = "", current = () => true, retain = retainMarkup(host),
}) {
  const { deviceId } = context;
  const state = { read: false, supported: false, inventory: null, calls: new Map(), open: new Set(), notice: "", error: "" };
  const lifetime = new AbortController();
  const live = () => !lifetime.signal.aborted && current() && context.active?.() !== false;
  const paint = () => {
    if (live() && state.read) retain(state.supported ? webhookPanelHtml(state, { projectId, framed }) : unsupportedHtml);
  };

  const pullList = createPager({
    live,
    request: cursor => context.rpc("webhooks.list", {
      ...(projectId === null ? {} : { project_id: projectId }), cursor, limit: LIST_LIMIT,
    }),
    accept: result => inventoryPageOf(result, projectId),
    write: (page, cursor) => writeInventoryPage(deviceId, projectId, page, { cursor }),
  });
  const callPagers = new Map();
  const pullCalls = (hookId, cursor = null) => {
    if (!callPagers.has(hookId)) callPagers.set(hookId, createPager({
      live,
      request: next => context.rpc("webhooks.calls", { hook_id: hookId, cursor: next, limit: CALLS_LIMIT }),
      accept: result => callsPageOf(result, hookId),
      write: (page, next) => writeCallsPage(deviceId, hookId, page, { cursor: next }),
    }));
    return callPagers.get(hookId)(cursor);
  };

  async function readList() {
    const inventory = await readInventory(deviceId, projectId);
    if (!live()) return;
    state.inventory = inventory;
    paint();
  }
  async function readHookCalls(hookId) {
    const page = await readCalls(deviceId, hookId);
    if (!live()) return;
    state.calls.set(hookId, page);
    paint();
  }
  async function readSupport() {
    const supported = await readWebhookSupport(deviceId);
    if (!live()) return;
    state.read = true;
    state.supported = supported;
    paint();
    if (supported) void pullList();
  }
  const refreshList = async () => {
    await pullList();
    await readList();
  };
  const report = (error, notice = "") => {
    state.error = error;
    state.notice = notice;
    paint();
  };
  const reportFailure = error => { if (live()) report(error?.message || "The device refused the request."); };
  const hookById = hookId => state.inventory?.hooks.find(hook => hook.hook_id === hookId);

  const isInventory = address => address.kind === "webhook-inventory" && address.entityId === (projectId || "");
  const stopCache = subscribeCache({ deviceId }, address => {
    if (address.kind === "webhook-support") void readSupport();
    else if (isInventory(address)) void readList();
    else if (address.kind === "webhook-calls" && state.open.has(address.sub)) void readHookCalls(address.sub);
  });
  const stopEvents = onWebhooksChanged(deviceId, event => {
    if (!live() || !state.supported) return;
    if (touchesScope(event, projectId)) void pullList();
    for (const hookId of state.open) {
      if (event?.truncated === true || event?.hook_ids?.includes(hookId)) void pullCalls(hookId);
    }
  });

  async function sendDelete(hook) {
    try {
      await context.rpc("webhooks.delete", {
        hook_id: hook.hook_id, expected_pending: hook.pending.count, operation_id: crypto.randomUUID(),
      });
      report("", `Deleted ${hook.label || "the webhook"}.`);
      await refreshList();
      return "done";
    } catch (error) {
      if (error?.code !== "conflict") { reportFailure(error); return "failed"; }
      await refreshList();
      return "conflict";
    }
  }

  // A newer rotation beat this one: both scopes holding the hook show its
  // credential's metadata now, before the list is read again.
  const showNewerCredential = (hook, newer) => Promise.all([...new Set([projectId, null, hook.project_id])]
    .map(scope => writeHookCredential(deviceId, scope, hook.hook_id, newer)));

  let rotation = null;
  const actions = {
    "more-hooks": () => pullList(state.inventory?.nextCursor ?? null).catch(reportFailure),
    "more-calls": hookId => pullCalls(hookId, state.calls.get(hookId)?.nextCursor ?? null).catch(reportFailure),
    calls(hookId) {
      if (state.open.delete(hookId)) { paint(); return; }
      state.open.add(hookId);
      void readHookCalls(hookId);
      void pullCalls(hookId);
    },
    async delete(hookId) {
      let changed = false;
      for (let hook = hookById(hookId); hook && isEditable(hook) && live(); hook = hookById(hookId)) {
        const confirmed = await confirmAction(deleteConfirmation(hook, changed), { host: overlay, signal: lifetime.signal });
        if (!confirmed || !live() || await sendDelete(hook) !== "conflict") return;
        changed = true;
      }
    },
    rotate: hookId => openRotation(hookId, { firstCredential: false }),
    "get-credential": hookId => openRotation(hookId, { firstCredential: true }),
  };
  function openRotation(hookId, { firstCredential }) {
    const hook = hookById(hookId);
    if (!hook || !isEditable(hook)) return;
    report("");
    rotation = openRotateDialog({
      rpc: context.rpc, hook, host: overlay, firstCredential,
      onSuperseded: newer => void showNewerCredential(hook, newer),
      onClosed: () => { if (live()) void refreshList(); },
    });
  }
  host.addEventListener("click", event => {
    const button = event.target.closest("button[data-webhook-action]");
    if (!button || button.disabled || !live()) return;
    void actions[button.dataset.webhookAction]?.(button.dataset.hookId);
  }, { signal: lifetime.signal });

  void readList().then(readSupport);
  return {
    repaint: paint,
    dispose() {
      lifetime.abort();
      void rotation?.close();
      stopCache();
      stopEvents();
      retain("");
    },
  };
}
