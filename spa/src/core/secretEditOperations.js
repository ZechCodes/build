import { sealSecretEdit } from "@build/secure-transport";
import { ApiError } from "./bridgeApi/index.js";
import { editSelectorOf, editSettlement, editSourceOf, sameEditSource } from "./secretEditMetadata.js";
import { inventoryScopeOf } from "./secretInventoryMetadata.js";
import { managementCallSupported } from "./secretManagementSupport.js";

const method = "secrets.edit";
const definitive = new Set(["busy", "conflict", "invalid_params", "invalid_scope", "project_archived",
  "unauthorized", "forbidden", "unsupported_feature", "unknown_method"]);
const unsentCodes = new Set(["scope_ended", "unavailable", "unsupported", "unsupported_feature"]);

function definitelyUnsent(error) {
  return error.cause?.bridgeRefusal !== true && (unsentCodes.has(error.code)
    || error.deadline === "admission" || error.cause?.uncertain === false);
}

function requireScope(current, uncertain = false) {
  return () => {
    if (!current()) throw new ApiError("scope_ended", "The secret edit scope changed.", { uncertain });
  };
}

function targetFor(source, destination = {}) {
  if (destination.mode === "keep") return null;
  if (destination.mode !== "set") return undefined;
  const target = editSelectorOf(destination.grant);
  if (!target || target.scope === "task_attachments" || sameEditSource(source, target)) return undefined;
  if (source.scope === "task_attachments" && target.scope === "project" && target.project_id === source.project_id) return undefined;
  return target;
}

function expiryFor(row, { mode, expires_at } = {}) {
  if (mode === "keep") return { mode };
  if (mode === "none") return { mode: row.expires_at === null ? "keep" : mode };
  if (mode !== "set" || !Number.isSafeInteger(expires_at) || expires_at <= 0) return null;
  return expires_at === row.expires_at ? { mode: "keep" } : { mode, expires_at };
}

function normalizedIntents({ valueMode, expiry, destination }, row, source) {
  const target = targetFor(source, destination);
  const deadline = expiryFor(row, expiry);
  if (target === undefined || !deadline || !["keep", "replace"].includes(valueMode)) return null;
  if (valueMode === "keep" && deadline.mode === "keep" && !target) return null;
  return {
    value_mode: valueMode,
    destination: target ? { mode: "set", grant: target } : { mode: "keep" },
    expiry: deadline,
  };
}

function pendingClaim(scope, row, source, change) {
  return {
    operation_id: crypto.randomUUID(), secret_id: row.secret_id, expected_revision: row.revision,
    source, coverage: inventoryScopeOf(scope), target: change.destination.grant ?? null,
  };
}

function receiptParams(claim) {
  const { source, secret_id, expected_revision, operation_id } = claim;
  return { mode: "edit_receipt", source, secret_id, expected_revision, operation_id };
}

function requestAuthority(greeting, params, current) {
  const opening = greeting();
  if (!current() || !opening?.current() || !managementCallSupported(opening.capabilities, method, params)) return null;
  return () => current() && opening.current();
}

function sealReplacement(context, takeValue, key, seal) {
  if (context.value_mode === "keep") return {};
  const value = takeValue?.();
  if (!value || !key) throw new Error("secret_invalid");
  const sealer = seal ?? sealSecretEdit;
  return sealer({ deviceTransportPublicKeyB64: key, context, value }).then(sealed_payload => ({ sealed_payload }));
}

export function createSecretEditOperations({
  deviceId, greeting, call, current, deviceTransportPublicKey, seal,
  claimEdit, readClaim, settleEdit, refreshSource,
}) {
  async function rejected(error, mode, claim, opening) {
    if (mode === "edit_receipt" || error.uncertain) return "pending";
    // A proved unsent apply cannot commit even if its opening has changed.
    // A bridge refusal belongs to the opening that authorized the request.
    const unsent = definitelyUnsent(error);
    if (!unsent && !definitive.has(error.code)) return "pending";
    const owns = unsent ? current : opening;
    if (!await settleEdit(claim, {}, owns)) return "pending";
    refreshSource(claim);
    return unsent ? "unavailable" : "refused";
  }

  async function send(params, row, claim, opening, dispatchCurrent) {
    let reply;
    try {
      reply = await call("secrets.edit", params, {
        assertCurrent: requireScope(dispatchCurrent),
        assertReplyCurrent: requireScope(opening, true),
      });
    } catch (error) {
      return rejected(error, params.mode, claim, opening);
    }
    const settlement = editSettlement(row, claim, reply);
    if (!settlement || !opening()) return "pending";
    if (!await settleEdit(claim, settlement, opening)) return "pending";
    refreshSource(claim);
    return reply.status;
  }

  async function claimAndSend(params, row, claim, opening, dispatchCurrent) {
    if (!dispatchCurrent()) return "changed";
    const claimed = await claimEdit(claim, dispatchCurrent);
    if (claimed !== "claimed") return claimed;
    if (!dispatchCurrent()) {
      await settleEdit(claim, {}, current);
      return "changed";
    }
    return send(params, row, claim, opening, dispatchCurrent);
  }

  async function applyEdit(scope, row, intents, { active = () => true, takeValue } = {}) {
    const source = editSourceOf(row);
    const change = source && normalizedIntents(intents, row, source);
    if (!change) return "invalid";
    const claim = pendingClaim(scope, row, source, change);
    const { mode: _mode, ...identity } = receiptParams(claim);
    const context = { ...identity, device_id: deviceId, actor: "device_user", ...change };
    const opening = requestAuthority(greeting, context, current);
    if (!opening || !active()) return "unavailable";
    const key = deviceTransportPublicKey();
    const owns = () => opening() && active() && (change.value_mode !== "replace" || key === deviceTransportPublicKey());
    let sealed;
    try { sealed = await sealReplacement(context, takeValue, key, seal); }
    catch { return "invalid_value"; }
    return claimAndSend({ mode: "apply", ...context, ...sealed }, row, claim, opening, owns);
  }

  async function recoverEdit(scope, row, { active = () => true } = {}) {
    const claim = await readClaim(inventoryScopeOf(scope), row);
    if (!claim) return "changed";
    const params = receiptParams(claim);
    const opening = requestAuthority(greeting, params, current);
    if (!opening || !active()) return "unavailable";
    return send(params, row, claim, opening, () => opening() && active());
  }

  return { applyEdit, recoverEdit };
}
