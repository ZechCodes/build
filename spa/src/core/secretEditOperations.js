import { sealSecretEdit } from "@build/secure-transport";
import { editSelectorOf, editSettlement, editSourceOf, sameEditSource } from "./secretEditMetadata.js";
import { inventoryScopeOf } from "./secretInventoryMetadata.js";
import { managementCallSupported } from "./secretManagementSupport.js";

const method = "secrets.edit";
const definitive = new Set(["conflict", "invalid_params", "invalid_scope", "project_archived",
  "unauthorized", "forbidden", "unsupported_feature", "unknown_method"]);

function normalizedIntents({ valueMode, expiry, destination }, row, source) {
  const target = destination?.mode === "set" ? editSelectorOf(destination.grant) : null;
  const sameGrant = sameEditSource(source, target)
    || source.scope === "task_attachments" && target?.scope === "project" && target.project_id === source.project_id;
  if (destination?.mode === "set" && (!target || sameGrant || target.scope === "task_attachments")) return null;
  const deadline = expiry?.expires_at;
  const changesExpiry = { set: Number.isSafeInteger(deadline) && deadline > 0 && deadline !== row.expires_at,
    none: row.expires_at !== null };
  const expiryMode = changesExpiry[expiry?.mode] === true ? expiry.mode : "keep";
  if (valueMode !== "keep" && valueMode !== "replace") return null;
  if (valueMode === "keep" && expiryMode === "keep" && !target) return null;
  return {
    value_mode: valueMode,
    destination: target ? { mode: "set", grant: target } : { mode: "keep" },
    expiry: expiryMode === "set" ? { mode: "set", expires_at: deadline } : { mode: expiryMode },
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
  return seal({ deviceTransportPublicKeyB64: key, context, value }).then(sealed_payload => ({ sealed_payload }));
}

export function createSecretEditOperations({
  deviceId, greeting, call, current, deviceTransportPublicKey, seal = sealSecretEdit,
  claimEdit, readClaim, settleEdit, refreshSource,
}) {
  async function send(params, row, claim, owns) {
    const assertCurrent = () => {
      if (!owns()) throw new Error("Secret edit scope changed");
    };
    let reply;
    try {
      reply = await call("secrets.edit", params, { assertCurrent });
    } catch (error) {
      if (!owns() || error?.uncertain !== false || !definitive.has(error.code)) return "pending";
      if (params.mode === "edit_receipt") return "pending";
      if (await settleEdit(claim, {}, owns)) refreshSource(claim);
      return "refused";
    }
    const settlement = editSettlement(row, claim, reply);
    if (!settlement || !owns()) return "pending";
    if (!await settleEdit(claim, settlement, owns)) return "pending";
    refreshSource(claim);
    return reply.status;
  }

  async function applyEdit(scope, row, intents, { active = () => true, takeValue } = {}) {
    const source = editSourceOf(row);
    const change = source && normalizedIntents(intents, row, source);
    if (!change) return "invalid";
    const claim = {
      operation_id: crypto.randomUUID(), secret_id: row.secret_id, expected_revision: row.revision,
      source, coverage: inventoryScopeOf(scope), target: change.destination.grant ?? null,
    };
    const { mode: _mode, ...identity } = receiptParams(claim);
    const context = { ...identity, device_id: deviceId, actor: "device_user", ...change };
    const opening = requestAuthority(greeting, context, () => current() && active());
    if (!opening) return "unavailable";
    const key = deviceTransportPublicKey();
    const owns = () => opening() && (change.value_mode !== "replace" || key === deviceTransportPublicKey());
    let sealed;
    try { sealed = await sealReplacement(context, takeValue, key, seal); }
    catch { return "invalid_value"; }
    if (!owns()) return "changed";
    const claimed = await claimEdit(claim, owns);
    if (claimed !== "claimed") return claimed;
    if (!owns()) {
      await settleEdit(claim, {}, current);
      return "changed";
    }
    return send({ mode: "apply", ...context, ...sealed }, row, claim, owns);
  }

  async function recoverEdit(scope, row, { active = () => true } = {}) {
    const claim = await readClaim(inventoryScopeOf(scope), row);
    if (!claim) return "changed";
    const params = receiptParams(claim);
    const owns = requestAuthority(greeting, params, () => current() && active());
    if (!owns) return "unavailable";
    return send(params, row, claim, owns);
  }

  return { applyEdit, recoverEdit };
}
