import { describe, expect, it } from "vitest";
import { choiceForOption, connectionOptions, selectDeviceTransport } from "../src/core/deviceTransportSelection.js";

const personal = "https://127.0.0.1:8443";
const hosted = "https://127.0.0.1:9443";
const projection = (fields = {}) => ({
  source: "webrtc", rtc_allowed: true, reason: null, origin: null, assignment_revision: null, ...fields,
});
const device = (transport) => ({ id: "dev", fingerprint: "pin", transport });
const manual = { deviceId: "dev", origin: personal, selected: "http" };
const automatic = { id: "automatic" };
const hostedRoute = projection({ source: "hosted", origin: hosted, assignment_revision: 1, rtc_allowed: false });
const personalRoute = projection({ source: "personal", origin: personal });
const rowFor = (model, id) => model.options.find((option) => option.id === id);

describe("selection from the committed device record", () => {
  it("projects the verified personal route without adding it to Automatic", () => {
    const record = device(personalRoute);
    const model = connectionOptions(record, null, true, automatic);
    expect(model).toMatchObject({ selectedId: "automatic", selection: { kind: "webrtc" }, needsConsent: false });
    const option = rowFor(model, "personal");
    expect(option).toMatchObject({
      kind: "http", origin: personal, state: "ready",
      operator: "Unknown HTTPS provider", reader: expect.stringContaining("Build can’t check who else can read"),
    });
    expect(connectionOptions(record, null, true, choiceForOption(option))).toMatchObject({
      selectedId: "personal", needsConsent: false,
      selection: { kind: "http", origin: personal, source: "personal", wssOnly: true },
    });
  });

  it("migrates a verified legacy URL and requires WSS and disclosure", () => {
    expect(selectDeviceTransport(device(), null, false).kind).toBe("webrtc");
    const migrated = connectionOptions(device(), manual, false);
    expect(migrated).toMatchObject({
      selectedId: "manual", needsConsent: true,
      selection: { kind: "http", origin: personal, source: "manual", wssOnly: true },
    });
    expect(migrated.selectedOption.reader).toContain("an HTTPS address you entered");
    expect(selectDeviceTransport(device(), manual, false, automatic).kind).toBe("webrtc");
    expect(connectionOptions(null, manual, false).selection.kind).toBe("blocked");
  });

  it("carries the same saved URL across the legacy and current issuer projections", () => {
    const record = device(personalRoute);
    const legacy = choiceForOption(connectionOptions(device(), manual, false).selectedOption);
    const current = connectionOptions(record, manual, true, legacy);
    expect(current).toMatchObject({
      selectedId: "personal", needsConsent: false,
      selection: { kind: "http", source: "personal", origin: personal },
    });
    expect(current.options.map(({ id }) => id)).toEqual(["webrtc", "personal"]);
    const approved = choiceForOption(current.selectedOption);
    expect(selectDeviceTransport(device(), manual, false, approved)).toMatchObject({ kind: "http", source: "manual", origin: personal });
    expect(selectDeviceTransport(device(), null, false, approved).kind).toBe("blocked");
  });

  it("preserves an unmatched saved URL without treating it as a current registration", () => {
    const saved = { ...manual, origin: "https://old.example" };
    const model = connectionOptions(device(personalRoute), saved, true);
    expect(model).toMatchObject({
      selectedId: "manual", selection: { kind: "blocked", reason: "route_unavailable" },
    });
    expect(rowFor(model, "manual")).toMatchObject({ state: "disabled", origin: saved.origin, reason: expect.any(String) });
    expect(rowFor(model, "personal").state).toBe("ready");
    expect(rowFor(connectionOptions(device(personalRoute), saved, true, automatic), "manual").state).toBe("disabled");
  });

  it("does not migrate a saved URL from a previous pairing or offer it on an unapproved device", () => {
    const oldPairing = { ...manual, fingerprint: "old-pin" };
    expect(connectionOptions(device(personalRoute), oldPairing, true)).toMatchObject({
      selectedId: "automatic", selection: { kind: "webrtc" }, needsConsent: false,
    });
    const unapproved = connectionOptions({ ...device(hostedRoute), approved: false }, manual, true);
    expect(unapproved.selection.kind).toBe("blocked");
    expect(unapproved.options.every((option) => option.state === "disabled")).toBe(true);
  });

  it.each([
    { route: hostedRoute, id: "hosted", origin: hosted },
    { route: { ...personalRoute, rtc_allowed: false }, id: "personal", origin: personal },
  ])("keeps a migrated $id route while requiring its disclosure", ({ route, id, origin }) => {
    const record = device(route);
    const model = connectionOptions(record, null, true);
    expect(model).toMatchObject({ selectedId: id, needsConsent: true, selection: { kind: "http", origin, wssOnly: true } });
    const migrated = { ...choiceForOption(model.selectedOption), consentPending: true };
    expect(connectionOptions(record, null, true, migrated)).toMatchObject({
      selectedId: id, needsConsent: true, selection: { key: model.selection.key },
    });
    expect(connectionOptions(record, null, true, automatic)).toMatchObject({
      selectedId: "automatic", selection: id === "hosted" ? { source: "hosted" } : { kind: "blocked", reason: "choose_connection" },
    });
  });

  it("honors affirmative bootstrap permission and holds with the cached reason after it ends", () => {
    const pending = device({ ...hostedRoute, origin: null, rtc_allowed: true, reason: "capacity" });
    expect(selectDeviceTransport(pending, null, true, automatic).kind).toBe("webrtc");
    const disallowed = device({ ...pending.transport, rtc_allowed: false });
    const model = connectionOptions(disallowed, null, true, automatic);
    expect(model.selection).toMatchObject({ kind: "blocked", reason: "capacity" });
    expect(rowFor(model, "webrtc")).toMatchObject({ state: "disabled", reason: expect.stringContaining("policy") });
    expect(rowFor(model, "hosted")).toMatchObject({ state: "disabled", reason: expect.stringContaining("capacity") });
    expect(selectDeviceTransport(disallowed, null, true, { id: "webrtc" })).toMatchObject({
      kind: "blocked", reason: "rtc_disallowed",
    });
    const legacyPending = device(projection({ rtc_allowed: false, reason: "setup_pending" }));
    expect(selectDeviceTransport(legacyPending, null, true, automatic).reason).toBe("setup_pending");
  });

  it.each(["personal", "webrtc", "hosted"])("does not infer WebRTC permission in a cached %s projection", (source) => {
    const transport = { source, origin: null, reason: null, assignment_revision: null };
    expect(selectDeviceTransport(device(transport), null, true, automatic)).toMatchObject({
      kind: "blocked", reason: "policy_unknown",
    });
  });

  it.each([
    { origin: "https://new.example" },
    { assignment_revision: 2 },
  ])("holds the previously chosen assignment when the issuer changes %j", (update) => {
    const initial = connectionOptions(device(hostedRoute), null, true);
    const approved = choiceForOption(initial.selectedOption);
    const changed = device({ ...hostedRoute, ...update, rtc_allowed: true });
    const model = connectionOptions(changed, null, true, approved);
    expect(model).toMatchObject({
      selectedId: "hosted", needsConsent: true, selection: { kind: "blocked", reason: "route_changed" },
      selectedOption: { state: "disabled", origin: hosted, assignmentRevision: 1 },
    });
    const replacement = rowFor(model, "hosted");
    expect(replacement.state).toBe("ready");
    const confirmed = selectDeviceTransport(changed, null, true, choiceForOption(replacement));
    expect(confirmed.kind).toBe("http");
    expect(confirmed.key).not.toBe(initial.selection.key);
    expect(selectDeviceTransport(changed, null, true, { ...approved, consentPending: true }).kind).toBe("blocked");
  });

  it("retains a retired HTTPS pin without falling back to eligible WebRTC", () => {
    const approved = choiceForOption(connectionOptions(device(hostedRoute), null, true).selectedOption);
    const model = connectionOptions(device(projection()), null, true, approved);
    expect(model).toMatchObject({
      selectedId: "hosted", needsConsent: false, selection: { kind: "blocked", reason: "route_unavailable" },
    });
    expect(rowFor(model, "hosted")).toMatchObject({ state: "disabled", origin: hosted, reason: expect.any(String) });
    expect(rowFor(model, "webrtc").state).toBe("ready");
  });

  it("binds consent to the operator and disclosure revision and retains no other fields", () => {
    const record = device(hostedRoute);
    const option = { ...connectionOptions(record, null, true).selectedOption, providerToken: "secret" };
    const choice = choiceForOption(option);
    expect(choice).toEqual({ id: "hosted", origin: hosted, operator: "Cloudflare", revision: 1, assignmentRevision: 1 });
    expect(option.reader).toContain("Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.");
    for (const stale of [{ ...choice, revision: 0 }, { ...choice, operator: "Other operator" }]) {
      expect(selectDeviceTransport(record, null, true, stale)).toMatchObject({ kind: "blocked", reason: "route_changed" });
    }
  });

  it("holds malformed policy and origin fields and omits unverifiable addresses", () => {
    expect(selectDeviceTransport(device(), manual, true)).toMatchObject({ kind: "blocked", reason: "policy_unknown" });
    expect(selectDeviceTransport(device(null), manual, false)).toMatchObject({ kind: "blocked", reason: "policy_unknown" });
    expect(selectDeviceTransport(device({ source: {}, rtc_allowed: true }), null, true).kind).toBe("blocked");
    const invalid = connectionOptions(device({ ...hostedRoute, origin: "https://user:password@example.net/path" }), null, true);
    expect(rowFor(invalid, "hosted")).toMatchObject({ state: "disabled", reasonCode: "invalid_origin" });
    expect(rowFor(invalid, "hosted")).not.toHaveProperty("origin");
    const noAssignment = connectionOptions(device({ ...hostedRoute, assignment_revision: null }), null, true);
    expect(rowFor(noAssignment, "hosted")).toMatchObject({ state: "disabled", reasonCode: "invalid_assignment" });
    expect(rowFor(connectionOptions(device(), { ...manual, deviceId: "other" }, false), "manual")).toBeUndefined();
  });
});

describe("registered HTTPS addresses", () => {
  const home = {
    option_id: "dd2399c1-5494-46d5-893a-e8fb8af5d140", origin: "https://192.168.1.2:9443",
    endpoint_epoch: "first", termination: "direct", enabled: true, assignment_revision: null,
  };
  const office = { ...home, option_id: "ab2399c1-5494-46d5-893a-e8fb8af5d141", origin: "https://studio.example" };
  const listing = (http_endpoints, overrides) => ({
    ...device(hostedRoute), transport_public_key_b64: "key", pairing_generation: "a".repeat(64), http_endpoints, ...overrides,
  });
  const model = (rows, selected = automatic) => connectionOptions(listing(rows), null, true, selected);
  const homeId = "direct-" + home.option_id;
  it("names Tailscale options without changing their origins or provider disclosures", () => {
    const origin = "https://studio.tail123.ts.net:9443";
    const direct = rowFor(model([{ ...home, origin }]), homeId);
    expect(direct).toMatchObject({ label: "Tailscale", origin, source: "direct", operator: "Bridge" });
    expect(direct.reader).toEqual(rowFor(model([home]), homeId).reader);
    expect(direct.reader).toContain("Build can’t check who else can read");
    const personal = connectionOptions(device({ ...personalRoute, origin }), null, true);
    const saved = connectionOptions(device(), { ...manual, origin }, false);
    const ordinary = connectionOptions(device(personalRoute), { ...manual, origin: hosted }, true);
    for (const option of [rowFor(personal, "personal"), rowFor(saved, "manual")]) {
      expect(option).toMatchObject({ label: "Tailscale", origin, operator: "Unknown HTTPS provider" });
      expect(option.reader).toEqual(rowFor(ordinary, option.source).reader);
      expect(option.reader).not.toEqual(direct.reader);
    }
  });
  it("includes only ready Direct, WebRTC and assigned Build tunnel options in Automatic", () => {
    const unknown = { ...office, termination: "unknown" };
    const record = listing([home, unknown], { transport: { ...hostedRoute, rtc_allowed: true } });
    const auto = connectionOptions(record, manual, true, automatic).selection;
    expect(auto).toMatchObject({ kind: "http", origin: home.origin });
    expect(auto.automaticRoutes.map((route) => route.source ?? route.kind)).toEqual(["direct", "hosted", "webrtc"]);
    expect(model([home, office]).selection.automaticRoutes.map((route) => route.origin)).toEqual([home.origin, office.origin, hosted]);
    expect(model([unknown]).selection.source).toBe("hosted");
    expect(model([home], { id: "webrtc" }).selection.kind).toBe("blocked");
    expect(model([home], choiceForOption(rowFor(model([home]), homeId))).selection.automaticRoutes).toBeUndefined();
  });
  it("requires encryption before consulting history, even on a legacy or misleading registration", () => {
    const restricted = choiceForOption({ id: "automatic", encryptedOnly: true });
    expect(restricted).toEqual({ id: "automatic-e2ee" });
    const named = { ...home, origin: "https://studio.tail123.ts.net", encrypted: true };
    const record = listing([named], { transport: { ...hostedRoute, build_webrtc: true, encrypted: true } });
    const resolve = () => connectionOptions(record, manual, true, restricted);
    const plan = resolve();
    expect(plan).toMatchObject({ selectedId: "automatic", encryptedOnly: true, selection: { kind: "webrtc" } });
    expect(plan.selection.automaticRoutes).toBeUndefined();
    expect(plan.options.map(row => [row.source, row.endToEnd])).toEqual([
      ["webrtc", true], ["direct", false], ["hosted", false], ["manual", false],
    ]);
    record.transport.build_webrtc = false;
    expect(resolve().selection).toMatchObject({ kind: "blocked", reason: "no_encrypted_connection" });
    expect(connectionOptions(record, manual, true, { id: "automatic-future" }).selection.kind).toBe("blocked");
    expect(connectionOptions(record, manual, true, automatic).selection.source).toBe("direct");
  });

  it("never makes setup, unverified tunnel assignments or personal addresses automatic", () => {
    for (const change of [{ assignment_revision: null }, { origin: null }, { reason: "provisioning" }, { source: "personal", assignment_revision: null }]) {
      const record = listing([], { transport: { ...hostedRoute, ...change } });
      expect(connectionOptions(record, manual, true, automatic).selection.kind).toBe("blocked");
    }
  });
  it("lists Direct addresses alongside the hosted tunnel and keeps the pin across a certificate renewal", () => {
    const before = model([home, office]);
    const pin = choiceForOption(rowFor(before, homeId));
    expect(rowFor(before, "hosted")).toMatchObject({ origin: hosted });
    expect(rowFor(before, "direct-" + office.option_id)).toMatchObject({ label: "Direct HTTPS", state: "ready" });
    expect(pin).toEqual({ id: homeId, origin: home.origin, operator: "Bridge", revision: 1 });
    const first = model([home, office], pin);
    expect(first.needsConsent).toBe(false);
    expect(first.selection).toMatchObject({ source: "direct", origin: home.origin, endpointEpoch: "first",
      optionId: home.option_id, pairingGeneration: "a".repeat(64) });
    const second = model([{ ...home, endpoint_epoch: "second" }, office], pin);
    expect(second.needsConsent).toBe(false);
    expect(second.selection.key).not.toBe(first.selection.key);
    expect(second.selection.endpointEpoch).toBe("second");
    expect(model([office], pin)).toMatchObject({ selectedId: homeId, selection: { kind: "blocked" } });
    expect(model([{ ...home, origin: "https://new.example" }], pin)).toMatchObject({
      needsConsent: true, selection: { kind: "blocked" },
    });
    expect(model([{ ...home, termination: "unknown" }], pin).selection.kind).toBe("blocked");
  });
  it("does not promote legacy unknown termination or duplicate the legacy direct route", () => {
    const legacy = { ...home, option_id: "legacy", origin: personal };
    const select = (row) => connectionOptions(listing([row], { transport: personalRoute }), manual, true, automatic);
    expect(select(legacy).options.map((o) => o.id)).toEqual(["webrtc", "direct-legacy"]);
    expect(select({ ...legacy, termination: "unknown" }).options.map((o) => o.id)).toEqual(["webrtc", "personal"]);
  });
  it("refuses conflicting, disabled or malformed descriptors before dial", () => {
    const cases = [
      [home, { ...office, origin: home.origin }], [home, { ...office, option_id: home.option_id }],
      [{ ...home, enabled: false }], [{ ...home, assignment_revision: 2 }], [{ ...home, origin: "https://127.1" }],
      [{ ...home, endpoint_epoch: "" }], [{ ...home, option_id: "hosted" }], [null, { ...home, origin: hosted }],
    ];
    for (const rows of cases) {
      expect(model(rows).options.some((o) => o.source === "direct" && o.state === "ready")).toBe(false);
    }
    const badPairing = connectionOptions(listing([home], { pairing_generation: null }), null, true, automatic);
    expect(rowFor(badPairing, homeId)?.state).not.toBe("ready");
  });
});

it("allows Automatic to fall back to WebRTC after hosted readiness without moving a tunnel pin", () => {
  const record = device({ ...hostedRoute, build_webrtc: true });
  const model = connectionOptions(record, null, true, automatic);
  expect(model.selection.automaticRoutes.map(route => route.source ?? route.kind)).toEqual(["hosted", "webrtc"]);
  expect(rowFor(model, "webrtc").state).toBe("ready");
  const pin = choiceForOption(rowFor(model, "hosted"));
  expect(selectDeviceTransport(record, null, true, pin)).toMatchObject({ kind: "http", origin: hosted });
});

it("keeps a WebRTC pin on denial or downgrade while Automatic prefers an existing tunnel", () => {
  const pin = { id: "webrtc" };
  for (const transport of [hostedRoute, { ...hostedRoute, rtc_allowed: true, build_webrtc: false },
    { ...hostedRoute, build_webrtc: "true" }]) {
    expect(connectionOptions(device(transport), null, true, pin)).toMatchObject({
      selectedId: "webrtc", selection: { kind: "blocked" },
    });
  }
  const current = device({ ...hostedRoute, build_webrtc: true });
  expect(connectionOptions(current, null, true)).toMatchObject({
    selectedId: "automatic", selection: { source: "hosted" },
  });
});

it("retains an explicit personal URL when upgrading a cached independent listing", () => {
  const current = device({ ...personalRoute, rtc_allowed: false, build_webrtc: true });
  expect(connectionOptions(current, manual, true)).toMatchObject({
    selectedId: "personal", needsConsent: true, selection: { kind: "http", origin: personal },
  });
  expect(connectionOptions(current, null, true).selection.kind).toBe("webrtc");
});
