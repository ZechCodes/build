import { automaticPlan } from "./automaticRoutes.js";
import { optionBinding, registeredOffers, sourceFor } from "./registeredHttps.js";
import { canonicalBridgeOrigin, httpEndpointHostname, isTailscaleHostname } from "./httpEndpoint.js";

export const webrtcSelection = Object.freeze({ kind: "webrtc", key: "webrtc" });
const hold = (reason) => ({ kind: "blocked", key: "blocked", reason });

/**
 * @typedef {Object} ConnectionOption
 * @property {string} id Stable picker value, including the option ID for named addresses.
 * @property {"webrtc"|"personal"|"hosted"|"manual"|"direct"} source Which existing route supplied the offer.
 * @property {"webrtc"|"http"} kind The transport implementation.
 * @property {string} label
 * @property {string} reader How this connection works and who may read traffic.
 * @property {boolean} endToEnd Whether Automatic may use this route in encrypted-only mode.
 * @property {string} operator
 * @property {string} [origin] Exact canonical HTTPS origin.
 * @property {number} revision The client’s traffic disclosure revision.
 * @property {number} [assignmentRevision] The issuer’s hosted assignment generation.
 * @property {"ready"|"disabled"} state
 * @property {string} [reason] Plain-text explanation for a disabled offer.
 * @property {string} [reasonCode]
 */

const unknownOperator = "Unknown HTTPS provider";
export const httpsPrivacy = "Build can’t check who else can read traffic sent to it.";
const tunnelWarning = "Cloudflare can read or change traffic sent through the tunnel.";
export const automaticTunnelNotice = `Unless you require end-to-end encryption, Automatic can use this device’s tunnel. ${tunnelWarning}`;
// Older readers block unknown choices. A boolean on "automatic" would be ignored.
const encryptedAutomatic = "automatic-e2ee";
const offerTypes = new Map([
  ["automatic", {
    label: "Automatic",
    reader: `Tries Direct HTTPS first, then an existing Build tunnel, then WebRTC. Never creates a tunnel. ${tunnelWarning}`,
  }],
  ["webrtc", {
    kind: "webrtc", endToEnd: true, label: "Build WebRTC", operator: "Build and Cloudflare TURN",
    reader: "Encrypted between your app and the bridge. If a direct path isn’t possible, Cloudflare TURN passes along the encrypted traffic.",
  }],
  ["direct", {
    kind: "http", label: "Direct HTTPS", operator: "Bridge",
    reader: `Connects to an HTTPS address set up on this device’s bridge. ${httpsPrivacy}`,
  }],
  ["personal", {
    kind: "http", label: "Personal HTTPS", operator: unknownOperator,
    reader: `Connects to a personal HTTPS address registered for this device. ${httpsPrivacy}`,
  }],
  ["hosted", {
    kind: "http", label: "Build HTTPS tunnel", operator: "Cloudflare",
    reader: "Goes through Build’s Cloudflare tunnel. Cloudflare can read or change your code, prompts, temporary access codes and terminal traffic.",
  }],
  ["manual", {
    kind: "http", label: "Saved HTTPS address", operator: unknownOperator,
    reader: `Connects to an HTTPS address you entered for this device. ${httpsPrivacy}`,
  }],
]);

export const automaticOption = Object.freeze({ id: "automatic", state: "ready", ...offerTypes.get("automatic") });

// Change this when the meaning of the traffic disclosure changes.
const disclosureRevision = 1;
const validRevision = (value) => Number.isSafeInteger(value) && value > 0;
const isPaired = (device) => typeof device?.id === "string" && !!device.id && device.approved !== false;
const hasIssuerProjection = (transport) => ["webrtc", "hosted", "personal"].includes(transport?.source);
const setupReasons = new Set(["setup_pending", "update_required", "provisioning", "capacity", "collision"]);

function canonicalOrigin(value) {
  try { return canonicalBridgeOrigin(value) === value ? value : undefined; }
  catch { return undefined; }
}

function offer(id, fields = {}, reasonCode) {
  const tailscale = id !== "hosted" && isTailscaleHostname(httpEndpointHostname(fields.origin));
  return {
    id, source: id, endToEnd: false, revision: disclosureRevision, ...offerTypes.get(id), ...fields,
    ...(tailscale && { label: "Tailscale" }),
    ...(reasonCode ? { state: "disabled", reasonCode, reason: transportReasonText(reasonCode) } : { state: "ready" }),
  };
}

const hasIndependentPolicy = (transport) => transport && Object.hasOwn(transport, "build_webrtc");

function rtcPolicyReason(legacy, transport) {
  // Only the pairing-aware projection can supersede the old bootstrap decision.
  const allowed = hasIndependentPolicy(transport)
    ? transport.build_webrtc : transport?.rtc_allowed;
  if (legacy || allowed === true) return undefined;
  return allowed === false ? "rtc_disallowed" : "policy_unknown";
}

function issuerHttpsReason(transport, origin, assignmentRevision) {
  if (transport.origin == null || transport.reason != null) {
    return setupReasons.has(transport.reason) ? transport.reason : "setup_pending";
  }
  if (!origin) return "invalid_origin";
  if (transport.source === "hosted" && !assignmentRevision) return "invalid_assignment";
  if (transport.source === "personal" && transport.assignment_revision != null) return "invalid_assignment";
  if (typeof transport.rtc_allowed !== "boolean") return "policy_unknown";
  return undefined;
}

function issuerHttpsOffer(transport) {
  if (!transport || transport.source === "webrtc") return null;
  const origin = canonicalOrigin(transport.origin);
  const assignmentRevision = validRevision(transport.assignment_revision) ? transport.assignment_revision : undefined;
  return offer(transport.source, {
    ...(origin && { origin }),
    ...(assignmentRevision && { assignmentRevision }),
  }, issuerHttpsReason(transport, origin, assignmentRevision));
}

function legacyOffer(device, preference, legacy, rtcReason) {
  if (!device || !["http", "webrtc"].includes(preference?.selected) || preference.deviceId !== device.id) return null;
  const origin = canonicalOrigin(preference.origin);
  if (!origin) return null;
  if (preference.fingerprint && preference.fingerprint !== device.fingerprint) return null;
  const unavailable = rtcReason === "policy_unknown" ? rtcReason : "route_unavailable";
  return offer("manual", { origin }, legacy ? undefined : unavailable);
}

export function choiceForOption(option) {
  const id = option?.id;
  if (id === "automatic") return { id: option.encryptedOnly === true ? encryptedAutomatic : id };
  if (id === "webrtc") return { id };
  return httpsChoice(option);
}

function httpsChoice(option) {
  const id = option?.id;
  const type = offerTypes.get(sourceFor(id));
  if (!type) return null;
  const { origin, operator, revision, assignmentRevision } = option;
  if (!canonicalOrigin(origin) || operator !== type.operator || !validRevision(revision)) return null;
  const binding = { id, origin, operator, revision };
  if (id !== "hosted") return binding;
  return validRevision(assignmentRevision) ? { ...binding, assignmentRevision } : null;
}

function wasLegacyDefault(transport, projected) {
  return !hasIndependentPolicy(transport) && projected?.state === "ready"
    && (projected.id === "hosted" || transport.rtc_allowed === false);
}

function migrateSelection(transport, projected, legacy, matchingPersonal, preference) {
  if (wasLegacyDefault(transport, projected)) return projected;
  if (preference?.selected !== "http" || !legacy) return null;
  return matchingPersonal ? projected : legacy;
}

function sameDisclosure(choice, option) {
  return choice.origin === option.origin && choice.operator === option.operator
    && choice.revision === option.revision && choice.assignmentRevision === option.assignmentRevision;
}

function matchingOffer(choice, options) {
  const exact = options.find((option) => option.id === choice.id);
  if (exact || !["manual", "personal"].includes(choice.id)) return exact;
  // A saved URL and the issuer registration can describe the same endpoint.
  return options.find((option) => ["manual", "personal"].includes(option.id)
    && option.state === "ready" && sameDisclosure(choice, option));
}

// Apply the restriction before consulting history or starting even a provisional
// dial. A Direct registration alone does not attest to end-to-end encryption.
function automaticEligible(option, encryptedOnly) {
  if (option.state !== "ready" || (encryptedOnly && !option.endToEnd)) return false;
  return ["webrtc", "direct", "hosted"].includes(option.source);
}

function automaticSelection(device, options, issuerReason, history, encryptedOnly) {
  const ready = options.filter((option) => automaticEligible(option, encryptedOnly));
  const https = ready.filter((row) => row.kind === "http").map((row) => selectionFor(device, row));
  const rtc = ready.some((row) => row.id === "webrtc") ? webrtcSelection : null;
  if (ready.length) {
    const plan = history && https.length ? history.plan(device, https, rtc) : automaticPlan(https, rtc);
    // A live plan may keep its old key when a sibling joins and wins a retry.
    // A stricter policy must still retire that attempt, even across tabs.
    if (!encryptedOnly) return plan;
    return { ...plan, routeSetKey: plan.automaticKey, automaticKey: encryptedAutomatic + plan.automaticKey };
  }
  if (encryptedOnly) return hold("no_encrypted_connection");
  if (options.some((row) => row.state === "ready")) return hold("choose_connection");
  return automaticUnavailable(options, issuerReason);
}

function automaticUnavailable(options, issuerReason) {
  const rtc = options.find((option) => option.id === "webrtc");
  if (rtc.reasonCode !== "rtc_disallowed") return hold(rtc.reasonCode);
  const setup = options.find((option) => option.source === "hosted" || option.source === "personal");
  return hold(setup?.reasonCode ?? (setupReasons.has(issuerReason) ? issuerReason : rtc.reasonCode));
}

function httpsSelection(device, option) {
  const { id, origin, source, assignmentRevision, operator, revision } = option;
  const fingerprint = typeof device.fingerprint === "string" ? device.fingerprint : undefined;
  const key = JSON.stringify([id, origin, assignmentRevision, operator, revision, fingerprint, optionBinding(option)]);
  return { kind: "http", key, origin, source, fingerprint, wssOnly: true, ...optionBinding(option) };
}

const selectionByKind = new Map([
  ["webrtc", () => webrtcSelection],
  ["http", httpsSelection],
]);

function selectionFor(device, option) {
  if (option.state === "disabled") return hold(option.reasonCode);
  return selectionByKind.get(option.kind)(device, option);
}

function selected(device, options, option, needsConsent) {
  return { options, selectedId: option.id, selectedOption: option, selection: selectionFor(device, option), needsConsent };
}

function retainPin(device, options, choice, current) {
  const needsConsent = current?.state === "ready";
  const reasonCode = needsConsent ? "route_changed" : current?.reasonCode ?? "route_unavailable";
  const origin = canonicalOrigin(choice.origin);
  const saved = offer(sourceFor(choice.id), {
    id: choice.id,
    ...(origin && { origin }),
    ...(validRevision(choice.assignmentRevision) && { assignmentRevision: choice.assignmentRevision }),
    ...(validRevision(choice.revision) && { revision: choice.revision }),
  }, reasonCode);
  const visible = needsConsent ? options : [...options.filter((option) => option.id !== choice.id), saved];
  return selected(device, visible, saved, needsConsent);
}

function resolvePin(device, options, choice) {
  const current = matchingOffer(choice, options);
  if (current && (current.kind === "webrtc" || sameDisclosure(choice, current))) {
    return selected(device, options, current, current.state === "ready" && choice.consentPending === true);
  }
  if (offerTypes.has(sourceFor(choice.id))) return retainPin(device, options, choice, current);
  return { options, selectedId: "automatic", selectedOption: null, selection: hold("invalid_choice"), needsConsent: false };
}

function listedHttps(device, transport, saved) {
  const previous = issuerHttpsOffer(transport);
  const registered = registeredOffers(device, previous, canonicalOrigin, offer);
  const replaced = previous?.id === "personal" && registered.some((row) => row.optionId === "legacy");
  const projected = replaced ? null : previous;
  const matchingPersonal = projected?.id === "personal" && projected.origin === saved?.origin;
  const distinct = matchingPersonal || registered.some((row) => row.origin === saved?.origin) ? null : saved;
  return { registered, projected, matchingPersonal, distinct };
}

function currentOffers(device, preference, policyAware) {
  const transport = hasIssuerProjection(device?.transport) ? device.transport : null;
  const legacy = !!device && device.transport === undefined && !policyAware;
  const rtcReason = rtcPolicyReason(legacy, transport);
  const saved = legacyOffer(device, preference, legacy, rtcReason);
  const { registered, projected, matchingPersonal, distinct } = listedHttps(device, transport, saved);
  const options = [offer("webrtc", {}, rtcReason), ...registered, projected, distinct].filter(Boolean);
  return { options, transport, projected, saved, matchingPersonal };
}

export function connectionOptions(device, preference, policyAware, choice = null, history) {
  const paired = isPaired(device) ? device : null;
  const { options, transport, projected, saved, matchingPersonal } = currentOffers(paired, preference, policyAware);
  const encryptedOnly = choice?.id === encryptedAutomatic;
  if (choice != null && choice.id !== "automatic" && !encryptedOnly) return resolvePin(paired, options, choice);
  const migration = choice == null ? migrateSelection(transport, projected, saved, matchingPersonal, preference) : null;
  if (migration) return selected(paired, options, migration, migration.state === "ready");
  return {
    options, selectedId: "automatic", selectedOption: null, needsConsent: false,
    encryptedOnly, selection: automaticSelection(paired, options, transport?.reason, history, encryptedOnly),
  };
}

export function selectDeviceTransport(device, preference, policyAware, choice) {
  return connectionOptions(device, preference, policyAware, choice).selection;
}

const reasonText = new Map([
  ["policy_unknown", "Waiting for Build to refresh this device’s connection policy."],
  ["update_required", "Update the Build bridge to finish HTTPS setup."],
  ["ipv6_literal", "Use a domain name that points to this IPv6 address."],
  ["invalid_origin", "The bridge reported an invalid HTTPS address."],
  ["invalid_assignment", "Waiting for Build to verify this device’s HTTPS tunnel."],
  ["setup_pending", "Waiting for this device’s HTTPS setup to finish."],
  ["provisioning", "Build is setting up this device’s HTTPS tunnel."],
  ["capacity", "Build is waiting for HTTPS tunnel capacity."],
  ["collision", "Build is resolving a conflict with this device’s HTTPS address."],
  ["rtc_disallowed", "The current connection policy disables WebRTC for this device."],
  ["no_encrypted_connection", "No end-to-end encrypted connection is available for this device."],
  ["choose_connection", "Choose an HTTPS connection for this device."],
  ["route_unavailable", "This connection is no longer available for this device."],
  ["route_changed", "Review the current HTTPS address and who can read traffic to connect."],
  ["invalid_choice", "Choose a connection for this device."],
]);

export const transportReasonText = (reason) => reasonText.get(reason) ?? "HTTPS setup is unavailable.";

export const terminalCompatibilityText = new Map([
  ["unknown", "HTTPS terminal support has not been checked yet."],
  ["wss", "Terminal over HTTPS"],
  ["update_required", "Update the Build bridge or desktop app to use HTTPS terminals."],
]);
