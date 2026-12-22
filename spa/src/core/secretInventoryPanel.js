import { authenticatedAccountId } from "./accountIdentity.js";
import { confirmAction } from "./confirm.js";
import { copyText } from "./clipboard.js";
import { cacheHealth } from "./localCache.js";
import { inventoryRowOf } from "./secretInventoryMetadata.js";
import { createSecretInventoryAudit } from "./secretInventoryAudit.js";
import { canRevokeInventoryRow, inventoryRowMatches, inventoryRowsHtml } from "./secretInventoryRender.js";
import { supportsManagementCoverage } from "./secretManagementSupport.js";
import { esc } from "./text.js";

function inventoryCoverages(scope) {
  if (scope.mode === "environment") return [scope];
  const { environmentId, ...base } = scope;
  const task = { ...base, include_task_attachments: true };
  return environmentId
    ? [base, task, { ...task, include_environment: true, environmentId }]
    : [base, task];
}

async function readInventorySnapshot(cache, coverages, active) {
  for (const coverage of coverages.toReversed()) {
    const snapshot = await cache.read(coverage, { active });
    if (snapshot || !active()) return snapshot;
  }
  return null;
}

function watchInventory(cache, scope, active, publish) {
  const scopes = inventoryCoverages(scope);
  let generation = 0, tracked, untrack;
  async function read(request) {
    const support = await cache?.readSupport();
    const supported = scopes.filter(candidate => supportsManagementCoverage(support, candidate));
    const coverage = supported.at(-1);
    const snapshot = await readInventorySnapshot(cache, supported, active);
    if (!active() || request !== generation) return;
    publish({ support, coverage, snapshot });
    if (coverage !== tracked) {
      untrack?.();
      tracked = coverage;
      untrack = coverage && cache.track(coverage, { active });
    }
  }
  const refresh = () => void read(++generation).catch(() => {});
  const unsubscribes = scopes.map(candidate => cache?.watch(candidate, refresh));
  refresh();
  return () => {
    generation += 1;
    unsubscribes.forEach(stop => stop?.());
    untrack?.();
  };
}

function accessNotice(state, scope) {
  if (!state.coverage) return state.support
    ? '<p class="dim">Update this device to manage secrets here.</p>' : '<p class="dim">No saved list yet.</p>';
  if (scope.mode === "agent") return effectiveCoverageNotice(state, scope);
  if (scope.mode !== "project") return "";
  if (!state.coverage.include_task_attachments) return '<p class="dim">Update this device to include task attachments.</p>';
  return state.snapshot?.coverage.include_task_attachments === false
    ? '<p class="dim">This saved list covers project and agent grants only.</p>' : "";
}

function effectiveCoverageNotice({ coverage, snapshot }, scope) {
  const saved = snapshot?.coverage || coverage;
  const omissions = [];
  if (scope.environmentId && !saved.include_environment) omissions.push("environment grants");
  if (!saved.include_task_attachments) omissions.push("task attachments");
  if (!omissions.length) return "";
  return `<p class="dim">This list excludes ${omissions.join(" and ")}.</p>`;
}

function isSameGrant(left, right) {
  return left?.secret_id === right.secret_id && left.source.kind === right.source.kind
    && left.source.project_id === right.source.project_id && left.source.environment_id === right.source.environment_id;
}

const actionControl = "button[data-secret-audit], button[data-secret-audit-more], button[data-secret-revoke], button[data-secret-copy], button[data-secret-edit], button[data-secret-edit-recover]";

export function inventoryCacheUnavailable() {
  const { state } = cacheHealth();
  return state === "absent" || state === "stood-down";
}

/** The inventory owns metadata and keyed rows. An editor can be mounted by
 * its caller in the supplied overlay with the exact management row and trigger. */
export function mountSecretInventory(host, {
  context, scope, retain, current, overlay, archived = () => false, agentName = id => id,
  onEdit, onCoverage, onCacheUnavailable, controls = () => "", focusFallback = () => host.querySelector("[data-secret-scope-filter]"),
}) {
  const cache = context.secretManagementCache;
  const lifetime = new AbortController();
  const active = () => !lifetime.signal.aborted && current() && (context.accountActive?.() ?? true);
  const filters = { scopeFilter: "", recipientFilter: "" };
  const namespace = { deviceId: context.deviceId, accountId: authenticatedAccountId() };
  let state, revoking, notice = "", warning = "";
  const revokeAttempts = new Map();
  const rows = () => state?.snapshot?.secrets || [];
  const rowFor = id => rows().find(row => row.secret_id === id);
  const heldEdit = id => Object.hasOwn(state?.snapshot?.pending || {}, id) && state.snapshot.pending[id];
  const visibleEdit = () => Boolean(onEdit && !archived());
  const savedCoverage = () => ({ ...state.coverage, ...state.snapshot?.coverage });
  let editor, editing, recovering;

  function reconcileEditor() {
    editor?.checkSnapshot?.({ latest: rowFor(editing), cachedSupport: state.support,
      pendingEdit: heldEdit(editing), serverNow: state.snapshot?.serverNow, archived: archived() });
  }

  function openEditor(row, trigger) {
    if (!visibleEdit() || row.status !== "available" || heldEdit(row.secret_id)) return;
    editor?.close?.();
    const coverage = savedCoverage();
    editing = row.secret_id;
    editor = onEdit({
      row, overlay, trigger, active, agentName, coverage,
      onClose() {
        editor = null;
        if (!active()) return;
        const focus = trigger.isConnected ? trigger
          : [...host.querySelectorAll("[data-secret-audit]")].find(button => button.dataset.secretAudit === row.secret_id);
        focus?.focus({ preventScroll: true });
      },
    });
    reconcileEditor();
  }

  async function recoverEdit(row) {
    if (recovering || !heldEdit(row.secret_id)) return;
    recovering = row.secret_id;
    paint();
    try {
      const outcome = await cache.recoverEdit(savedCoverage(), row, { active });
      if (outcome === "accepted") notice = "Edit saved.";
      if (outcome === "abandoned") notice = "The previous edit was abandoned. You can edit again.";
      if (outcome === "outcome_unavailable") notice = "The earlier outcome is unavailable. Refreshing the grant.";
      if (outcome === "pending" || outcome === "unavailable") warning = "The edit is still pending. Check again to recover the result.";
    } catch {
      warning = "The edit is still pending. Check again to recover the result.";
    } finally {
      recovering = null;
      paint();
    }
  }

  const restoreActionFocus = (trigger, id) => {
    const fallback = [...host.querySelectorAll("[data-secret-audit]")].find(button => button.dataset.secretAudit === id);
    const next = trigger.isConnected ? trigger : fallback || focusFallback();
    next?.focus({ preventScroll: true });
  };

  function paint() {
    if (!active() || !state) return;
    reconcileEditor();
    if (scope.mode === "environment" && !state.coverage) { retain(""); return; }
    const focused = host.ownerDocument.activeElement;
    const focusedRow = focused?.closest("[data-secret-row]");
    const options = { ...filters, deviceId: context.deviceId, agentName, canEdit: visibleEdit(), pending: state.snapshot?.pending, recovering, revoking, audit: audit.view(rows()) };
    retain(`<section class="secret-inventory" aria-label="Secret inventory">${controls()}
      ${accessNotice(state, scope)}${state.coverage ? inventoryRowsHtml(state.snapshot, options) : ""}
      <div role="status">${esc(notice)}</div><div role="alert" class="adderr">${esc(warning)}</div>
    </section>`);
    if (focusedRow && !focused.isConnected) restoreActionFocus(focused, focusedRow.dataset.patchKey);
  }

  const audit = createSecretInventoryAudit({
    namespace, call: context.rpc, active, signal: lifetime.signal, paint,
    failure: message => { warning = message; paint(); },
  });

  function publish(next) {
    state = next;
    const currentRows = rows();
    if (!currentRows.some(row => row.recipient?.agent_id === filters.recipientFilter)) filters.recipientFilter = "";
    for (const [id, attempt] of revokeAttempts) {
      if (rowFor(id)?.revision !== attempt.revision) revokeAttempts.delete(id);
    }
    audit.reconcile(currentRows);
    onCoverage?.(Boolean(state.coverage));
    paint();
  }

  async function revoke(row, trigger) {
    if (revoking || !canRevokeInventoryRow(row)) return;
    revoking = row.secret_id;
    paint();
    try {
      const intro = row.grant === "environment"
        ? "Revoke this grant for every project in the environment." : "Remove access to this grant immediately.";
      const confirmed = await confirmAction({ title: `Revoke ${row.name}?`, intro, confirmLabel: "Revoke", danger: true },
        { host: overlay, signal: lifetime.signal });
      if (active()) restoreActionFocus(trigger, row.secret_id);
      if (!confirmed) return;
      await sendRevoke(row);
    } catch {
      if (active()) warning = "The revoke could not be confirmed. Try again.";
    } finally {
      revoking = null;
      paint();
    }
  }

  async function sendRevoke(row) {
    const assertCurrent = () => {
      const latest = rowFor(row.secret_id);
      if (!active() || !isSameGrant(latest, row) || latest.revision !== row.revision || !canRevokeInventoryRow(latest)) {
        throw new Error("The selected secret changed.");
      }
    };
    assertCurrent();
    const attempt = revokeAttempts.get(row.secret_id) || { revision: row.revision, operationId: crypto.randomUUID() };
    revokeAttempts.set(row.secret_id, attempt);
    const answer = await context.rpc("secrets.revoke", {
      scope: row.source, secret_id: row.secret_id, operation_id: attempt.operationId,
    }, { assertCurrent, signal: lifetime.signal });
    const acknowledged = inventoryRowOf(answer.secret);
    if (!isSameGrant(acknowledged, row) || canRevokeInventoryRow(acknowledged)) throw new Error("Invalid revoke receipt");
    await cache.acknowledge([acknowledged], { active });
  }

  const actions = {
    audit: row => audit.open(row),
    "audit-more": () => audit.more(),
    revoke,
    async copy(row) {
      const copied = await copyText(row.secret_id, { clipboard: navigator.clipboard });
      notice = copied ? "Secret ID copied." : "The secret ID could not be copied.";
      paint();
    },
    edit: openEditor,
    "edit-recover": recoverEdit,
  };

  function click(event) {
    const trigger = event.target.closest(actionControl);
    if (!trigger || !active() || trigger.getAttribute("aria-disabled") === "true") return;
    const attribute = trigger.getAttributeNames().find(name => name.startsWith("data-secret-"));
    const row = rowFor(trigger.getAttribute(attribute));
    if (!row) return;
    notice = ""; warning = "";
    void actions[attribute.slice("data-secret-".length)](row, trigger);
  }

  function change(event) {
    const { target } = event;
    if (target.matches("[data-secret-scope-filter]")) {
      filters.scopeFilter = target.value;
      filters.recipientFilter = "";
    } else if (target.matches("[data-secret-recipient-filter]")) {
      filters.recipientFilter = target.value;
    } else return;
    audit.reconcile(rows().filter(row => inventoryRowMatches(row, filters)));
    paint();
  }

  const stop = watchInventory(cache, scope, active, next => {
    // Keep row actions bound to the saved inventory when storage stops answering.
    if (!onCacheUnavailable || next.snapshot || !inventoryCacheUnavailable()) {
      publish(next);
    } else if (!state?.snapshot) {
      onCacheUnavailable();
    }
  });
  host.addEventListener("click", click, { signal: lifetime.signal });
  host.addEventListener("change", change, { signal: lifetime.signal });
  return {
    repaint: paint,
    dispose() {
      lifetime.abort();
      editor?.close?.();
      stop();
      audit.clear();
    },
  };
}
