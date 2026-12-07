import { terminalSecretEntry } from "./secretMetadataRecords.js";

const recipientKeys = ["owner_id", "agent_id", "conversation_id", "generation"];

const text = value => typeof value === "string" && value.length > 0;
const fields = (source, keys) => keys.every(key => text(source[key]))
  ? Object.fromEntries(keys.map(key => [key, source[key]])) : null;

export function editSelectorOf(selector) {
  const scope = selector?.scope;
  const keys = {
    environment: ["environment_id"],
    project: ["project_id"],
    task_attachments: ["project_id"],
    agent: ["project_id", ...recipientKeys],
  }[scope];
  const identity = keys && Array.isArray(keys) && fields(selector, keys);
  return identity ? { scope, ...identity } : null;
}

export function editSourceOf(row) {
  const source = row.source;
  const scope = source.kind === "task" ? "task_attachments" : source.kind;
  return editSelectorOf({ ...source, ...row.recipient, scope });
}

export const sameEditSource = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function matchingEditRow(rows, { secret_id, source }) {
  return rows.find(row => row.secret_id === secret_id && sameEditSource(editSourceOf(row), source));
}

export function claimsInInventory(claims, rows) {
  return Object.freeze(Object.fromEntries(claims.filter(claim => matchingEditRow(rows, claim))
    .map(claim => [claim.secret_id, Object.freeze({ operation_id: claim.operation_id })])));
}

export function settledEditClaims(claims, scope, rows, removed = false) {
  const ownsCoverage = claim => sameEditSource(claim.coverage, scope);
  const next = claims.filter(claim => {
    const row = matchingEditRow(rows, claim);
    if (row) return !terminalSecretEntry(row) || row.revision < claim.expected_revision;
    return !ownsCoverage(claim) || !removed;
  });
  return next.length === claims.length ? null : next;
}

const validRevision = value => Number.isSafeInteger(value) && value > 0;
const validExpiry = value => value === null || validRevision(value);
const validSecretId = value => typeof value === "string" && /^sec_[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u.test(value);

function successorOf(row, grant, reply) {
  const { secret_id, revision, expires_at } = reply;
  if (!validSecretId(secret_id) || secret_id === row.secret_id || revision !== 1 || !validExpiry(expires_at)) return null;
  const { scope, project_id, environment_id } = grant;
  return {
    secret_id, name: row.name, revision, expires_at, grant: scope, status: "available",
    source: scope === "environment" ? { kind: scope, environment_id } : { kind: scope, project_id },
    origin: { kind: "scope_move" },
    ...(scope === "agent" ? { recipient: fields(grant, recipientKeys) } : {}),
  };
}

function acceptedEdit(row, claim, reply) {
  const { revision, expires_at, successor } = reply;
  if (revision !== claim.expected_revision + 1 || !validExpiry(expires_at)) return null;
  if (!claim.target) {
    if (successor !== undefined) return null;
    return { entries: [{ ...row, revision, expires_at }] };
  }
  if (successor === undefined) return { removeThrough: revision };
  const next = successorOf(row, claim.target, successor ?? {});
  return next && { entries: [{ ...row, revision, status: "revoked" }, next] };
}

export function editSettlement(row, claim, reply) {
  if (!validRevision(reply?.revision)) return null;
  if (reply.status === "accepted") return acceptedEdit(row, claim, reply);
  if (reply.status === "outcome_unavailable" && reply.revision > claim.expected_revision) {
    return { removeThrough: reply.revision };
  }
  if (reply.status === "abandoned" && reply.revision === claim.expected_revision + 1) {
    if (row.revision !== claim.expected_revision) return {};
    return { entries: [{ ...row, revision: reply.revision }] };
  }
  return null;
}
