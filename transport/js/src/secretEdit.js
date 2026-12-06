import { invalid, objectFields, sealSecretEnvelope, text, UUID } from './secretsUpload.js';

const SELECTOR_FIELDS = new Map([
  ['project', ['project_id']],
  ['environment', ['environment_id']],
  ['agent', ['project_id', 'owner_id', 'agent_id', 'conversation_id', 'generation']],
  ['task_attachments', ['project_id']],
]);
const CONTEXT_FIELDS = [
  'device_id', 'actor', 'operation_id', 'secret_id', 'source',
  'expected_revision', 'destination', 'value_mode', 'expiry',
];

function editText(value) {
  text(value);
  if (/[\uD800-\uDFFF]/u.test(value)) invalid();
}

function selector(value) {
  const fields = SELECTOR_FIELDS.get(value?.scope);
  if (!fields) invalid();
  objectFields(value, ['scope', ...fields]);
  for (const field of fields) editText(value[field]);
}

function destination(value) {
  switch (value?.mode) {
    case 'keep':
      objectFields(value, ['mode']);
      break;
    case 'set':
      objectFields(value, ['mode', 'grant']);
      selector(value.grant);
      if (value.grant.scope === 'task_attachments') invalid();
      break;
    default:
      invalid();
  }
}

function positiveInteger(value) {
  if (!Number.isSafeInteger(value) || value <= 0) invalid();
}

function canonicalUuid(value) {
  return typeof value === 'string' && value.length === 36 && UUID.test(value);
}

function expiry(value) {
  switch (value?.mode) {
    case 'keep':
    case 'none':
      objectFields(value, ['mode']);
      break;
    case 'set':
      objectFields(value, ['mode', 'expires_at']);
      positiveInteger(value.expires_at);
      break;
    default:
      invalid();
  }
}

export function sealSecretEditWithSodium(sodium, { deviceTransportPublicKeyB64, context, value }) {
  objectFields(context, CONTEXT_FIELDS);
  editText(context.device_id);
  editText(context.actor);
  if (!canonicalUuid(context.operation_id)) invalid();
  if (typeof context.secret_id !== 'string' || !context.secret_id.startsWith('sec_') || !canonicalUuid(context.secret_id.slice(4))) invalid();
  positiveInteger(context.expected_revision);
  selector(context.source);
  destination(context.destination);
  expiry(context.expiry);
  if (context.value_mode !== 'replace') invalid();
  return sealSecretEnvelope(sodium, deviceTransportPublicKeyB64, {
    domain: 'build.secrets.edit', version: 1, kind: 'replace', context,
  }, value);
}
