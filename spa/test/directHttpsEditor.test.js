// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const setup = vi.hoisted(() => vi.fn());
const confirmAction = vi.hoisted(() => vi.fn());
vi.mock("../src/core/confirm.js", () => ({ confirmAction }));
import { mountDirectHttpsEditor, directOrigin } from "../src/core/directHttpsEditor.js";

const profile = { id: "home", label: "Home certificate", bind: "192.168.1.3:8443" };
const listing = { revision: 7, profiles: [profile], addresses: [] };
const row = { id: "first", origin: "https://desk.example", profile_id: "home", enabled: true };
const get = (selector) => document.querySelector(selector);
const press = (key) => get("[data-direct-" + key + "]").click();
const field = (name) => get("[name=" + name + "]");
const fill = (name, value) => {
  field(name).value = value;
  field(name).dispatchEvent(new Event("input", { bubbles: true }));
};
let editor;
let refresh;
const launch = async (inventory = listing) => {
  setup.mockResolvedValueOnce(inventory);
  press("add");
  await vi.waitFor(() => expect(field("host")).not.toBeNull());
};
beforeEach(() => {
  document.body.innerHTML = '<div id="editor"></div>';
  setup.mockReset();
  confirmAction.mockReset();
  refresh = vi.fn();
  editor = mountDirectHttpsEditor(get("#editor"), "device", { setup, refresh, scope: () => "pair" });
});
afterEach(() => { editor.dispose(); document.body.replaceChildren(); });

it("accepts names and canonical IPv4 and rejects schemes, IPv6, aliases and invalid ports", () => {
  expect(directOrigin("Desk.example", "443")).toBe(row.origin);
  expect(directOrigin("192.168.1.2", "8443")).toBe("https://192.168.1.2:8443");
  for (const host of ["127.1", "https://desk.example", "host:123", "foo:bar@host", "123", "user@host", "[::1]", "::1", "desk.example/", "x?y"]) {
    expect(() => directOrigin(host, "443")).toThrow();
  }
  for (const port of ["", "0", "456789", "0443", "-1", "2.1"]) expect(() => directOrigin("desk.example", port)).toThrow();
});

it("requires a test of the exact draft, discloses readers and submits only a profile ID", async () => {
  expect(setup).not.toHaveBeenCalled();
  await launch();
  expect(document.body.textContent).not.toMatch(/IPv6|Chromium/);
  expect(document.body.textContent).toContain("available to Automatic on all your signed-in devices");
  expect(document.body.textContent).toContain("straight to this computer");
  expect(document.body.textContent).toContain("Build can’t check who else can read traffic sent to it.");
  fill("host", "2001:db8::1");
  expect(document.body.textContent).toContain("Use a domain name that points to this IPv6 address.");
  fill("host", "desk.example");
  expect(document.body.textContent).not.toMatch(/IPv6/);
  setup.mockResolvedValueOnce({ ok: true });
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-save]").disabled).toBe(false));
  fill("port", "4443");
  expect(get("[data-direct-save]").disabled).toBe(true);
  setup.mockResolvedValueOnce({ ok: true });
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-save]").disabled).toBe(false));
  setup.mockResolvedValueOnce({ ...listing, revision: 8 });
  press("save");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(setup.mock.calls.at(-1)[1]).toEqual({
    action: "add", origin: row.origin + ":4443", profile_id: "home", revision: 7, accept_direct: true,
  });
});

it("reports the difference between a valid profile and a failed network check", async () => {
  await launch();
  fill("host", "desk.example");
  setup.mockResolvedValueOnce({ ok: false });
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-save]").textContent).toMatch(/Save anyway/));
  expect(get("[data-direct-result]").textContent).toContain("can’t use this address until the bridge answers");
  expect(get("[data-direct-save]").disabled).toBe(false);
});

it("prevents saving after a failed profile check and never renders raw errors", async () => {
  await launch();
  fill("host", "desk.example");
  setup.mockRejectedValueOnce(new Error("/private/keys/desk.pem"));
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-test]").disabled).toBe(false));
  expect(document.body.textContent).not.toContain("/private");
  expect(get("[data-direct-save]").disabled).toBe(true);
});

it("requires confirmation to disable the last address and cancels on disposal", async () => {
  setup.mockResolvedValueOnce({ ...listing, addresses: [row] });
  press("manage");
  await vi.waitFor(() => expect(get("[data-direct-disable]")).not.toBeNull());
  confirmAction.mockResolvedValueOnce(false);
  press("disable");
  await vi.waitFor(() => expect(confirmAction).toHaveBeenCalledOnce());
  expect(confirmAction.mock.calls[0][0].intro).toMatch(/last/i);
  expect(setup).toHaveBeenCalledTimes(1);
  confirmAction.mockResolvedValueOnce(true);
  setup.mockResolvedValueOnce(listing);
  press("disable");
  await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(2));
  expect(setup.mock.calls[1][1]).toEqual({ action: "disable", revision: 7, id: "first", confirm_last_route: true });
  editor.dispose();
  expect(setup.mock.calls[1][2].signal.aborted).toBe(true);
});

it("retains the profile selection and origin, and enables a disabled address only after a fresh test", async () => {
  setup.mockResolvedValueOnce({ ...listing, addresses: [{ ...row, enabled: false }] });
  press("manage");
  await vi.waitFor(() => expect(get("[data-direct-edit]")).not.toBeNull());
  press("edit");
  expect(field("host").value).toBe("desk.example");
  expect(field("profile").value).toBe("home");
  setup.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(listing);
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-save]").disabled).toBe(false));
  press("save");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(setup.mock.calls.at(-1)[1]).toEqual({
    action: "edit", id: "first", origin: row.origin, profile_id: "home", revision: 7, accept_direct: true,
  });
});

it("does not accept a test if the draft changed while the reply was in flight", async () => {
  await launch();
  fill("host", "desk.example");
  const { resolve, promise } = Promise.withResolvers();
  setup.mockReturnValueOnce(promise);
  press("test");
  fill("host", "different.example");
  resolve({ ok: true });
  await vi.waitFor(() => expect(get("[data-direct-test]").disabled).toBe(false));
  expect(get("[data-direct-save]").disabled).toBe(true);
});

it("closes on re-pairing and discards a late inventory", async () => {
  let pairing = "first";
  editor = mountDirectHttpsEditor(get("#editor"), "device", { setup, refresh, scope: () => pairing });
  const { resolve, promise } = Promise.withResolvers();
  setup.mockReturnValueOnce(promise);
  press("add");
  pairing = "second";
  editor.paint();
  expect(setup.mock.calls[0][2].signal.aborted).toBe(true);
  resolve(listing);
  await promise;
  expect(field("host")).toBeNull();
});

it("gives local steps for an empty profile list", async () => {
  setup.mockResolvedValueOnce({ ...listing, profiles: [] });
  press("add");
  await vi.waitFor(() => expect(document.body.textContent).toContain("build-bridge connections profile add"));
  expect(get("[data-direct-test]")).toBeNull();
});

const spare = { id: "office", label: "Office certificate", bind: "192.168.1.3:9443", used_by: [] };

it("marks conflicting listeners in use, including disabled addresses with a different certificate", async () => {
  await launch({
    ...listing,
    profiles: [{ ...profile, used_by: [row.id] }, spare],
    addresses: [{ ...row, profile_id: null, enabled: false }],
  });
  expect(field("profile").value).toBe("office");
  expect(field("profile").options[0].disabled).toBe(true);
  expect(field("profile").options[0].text).toBe("Home certificate · In use by https://desk.example");
  expect(get("[data-direct-bind]").textContent).toContain(spare.bind);
  fill("host", "desk.example");
  fill("profile", "home");
  press("test");
  expect(setup).toHaveBeenCalledOnce();
});

it("shows how to proceed if every profile on an older bridge is already in use", async () => {
  await launch({ ...listing, addresses: [{ ...row, enabled: false }] });
  expect(field("profile").options[0].disabled).toBe(true);
  expect(get("[data-direct-test]").disabled).toBe(true);
  expect(get("[data-direct-save]").disabled).toBe(true);
  expect(document.body.textContent).toMatch(/all.*in use/i);
  expect(get("[data-direct-bind] code")?.textContent).toBe("build-bridge connections profile add");
});

it.each([{ reason: "in_use" }, { ok: false, reason: "in_use" }])(
  "allows the current listener in Edit and refuses to save an untested certificate (%j)", async (reply) => {
    setup.mockResolvedValueOnce({
      ...listing, addresses: [row], profiles: [
        { ...profile, used_by: [row.id] },
        { ...profile, id: "renewed", label: "New certificate", used_by: [row.id] },
        { ...spare, used_by: [row.id, "other"] },
      ],
    });
    press("manage");
    await vi.waitFor(() => expect(get("[data-direct-edit]")).not.toBeNull());
    press("edit");
    expect(field("profile").value).toBe("home");
    expect([...field("profile").options].map((o) => o.disabled)).toEqual([false, false, true]);
    fill("profile", "renewed");
    setup.mockResolvedValueOnce(reply);
    press("test");
    await vi.waitFor(() => expect(get("[data-direct-test]").disabled).toBe(false));
    expect(get("[data-direct-result]").textContent).toMatch(/in use.*another connection.*disable/i);
    expect(get("[data-direct-save]").disabled).toBe(true);
    expect(document.body.textContent).not.toContain("Save anyway");
    press("save");
    expect(setup).toHaveBeenCalledTimes(2);
  },
);

it("rechecks other devices before saving an unverified address", async () => {
  const registeredElsewhere = vi.fn(() => false);
  editor = mountDirectHttpsEditor(get("#editor"), "device", { setup, refresh, scope: () => "pair", registeredElsewhere });
  await launch();
  fill("host", "desk.example");
  setup.mockResolvedValueOnce({ ok: false });
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-save]").disabled).toBe(false));
  registeredElsewhere.mockReturnValue(true);
  press("save");
  expect(registeredElsewhere).toHaveBeenCalledWith(row.origin + ":8443");
  expect(get("[data-direct-result]").textContent).toContain("different device");
  expect(get("[data-direct-save]").disabled).toBe(true);
  expect(setup).toHaveBeenCalledTimes(2);
});

it.each([
  ["certificate_name", "doesn’t cover this domain or IP address"],
  ["certificate_expired", "has expired"],
  ["certificate_untrusted", "doesn’t trust"],
])("explains %s only after negotiating certificate reasons", async (reason, message) => {
  await launch({ ...listing, certificate_reasons: true });
  fill("host", "desk.example");
  setup.mockResolvedValueOnce({ reason });
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-test]").disabled).toBe(false));
  expect(setup.mock.calls.at(-1)[1]).toMatchObject({ action: "test", certificate_reasons: true });
  expect(get("[data-direct-result]").textContent).toContain(message);
  expect(get("[data-direct-save]").disabled).toBe(true);
  expect(document.body.textContent).not.toContain("Save anyway");
});

it.each([undefined, false, null, "true", 1])("uses the old bridge request and warning for support %s", async flag => {
  await launch(flag === undefined ? listing : { ...listing, certificate_reasons: flag });
  fill("host", "desk.example");
  setup.mockRejectedValueOnce(new Error("unavailable"));
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-test]").disabled).toBe(false));
  expect(setup.mock.calls.at(-1)[1]).not.toHaveProperty("certificate_reasons");
  expect(get("[data-direct-status]").textContent).toContain("couldn’t verify this setup");
  expect(get("[data-direct-save]").disabled).toBe(true);
});

it("keeps diagnostics off writes and handles an unknown reason without exposing it", async () => {
  await launch({ ...listing, certificate_reasons: true });
  fill("host", "desk.example");
  setup.mockResolvedValueOnce({ reason: "/private/keys", ok: false });
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-test]").disabled).toBe(false));
  expect(get("[data-direct-result]").textContent).toContain("couldn’t verify this setup");
  expect(document.body.textContent).not.toContain("/private");
  expect(get("[data-direct-save]").disabled).toBe(true);
  setup.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(listing);
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-save]").disabled).toBe(false));
  press("save");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(setup.mock.calls.at(-1)[1]).not.toHaveProperty("certificate_reasons");
});

const origin = "https://desk.example:8443";
const published = {
  ...listing, published_addresses: true, certificate_reasons: true,
  profiles: [{ ...profile, origins: [origin] }],
};
const tailscale = { origin: "https://desk.tail1234.ts.net:9443", bind: "100.101.102.103:9443" };
const offer = async (inventory = published) => {
  setup.mockResolvedValueOnce(inventory);
  press("add");
  await vi.waitFor(() => expect(get("[data-direct-manual]")).not.toBeNull());
};
const requests = () => setup.mock.calls.map(([, request]) => request);

it("lists only available actions and tests then saves the exact published address in one press", async () => {
  await offer({ ...published, tailscale });
  expect(field("host")).toBeNull();
  expect(document.body.textContent).toContain("Build learns this address");
  expect(document.body.textContent).toContain("desk.example:8443");
  expect(document.querySelectorAll(".direct-editor .btn.primary")).toHaveLength(1);
  expect(get("[data-direct-suggest]").classList.contains("primary")).toBe(true);
  setup.mockResolvedValueOnce({ ok: true, browser: true }).mockResolvedValueOnce({ revision: 8 });
  press("suggest");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  const draft = { revision: 7, origin, profile_id: profile.id };
  expect(requests()).toEqual([
    { action: "list" }, { action: "test", ...draft, certificate_reasons: true, diagnostics: true },
    { action: "add", ...draft, accept_direct: true },
  ]);
});

it("offers to correct a saved port on its own reserved listener without adding a duplicate", async () => {
  await offer({
    ...published, profiles: [{ ...published.profiles[0], used_by: [row.id] }], addresses: [row],
  });
  expect(document.body.textContent).toMatch(/443.*8443/);
  setup.mockResolvedValueOnce({ ok: true, browser: true }).mockResolvedValueOnce({ revision: 8 });
  press("suggest");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(requests()[1]).toMatchObject({ id: row.id, origin });
  expect(requests()[2]).toEqual({ action: "edit", id: row.id, revision: 7, profile_id: profile.id, origin, accept_direct: true });
});

it("keeps saved addresses and overlapping listeners out of the actions", async () => {
  await offer({
    ...published, profiles: [{ ...profile, origins: [origin, "https://other.example:8443"], used_by: [row.id] }],
    addresses: [{ ...row, origin }],
  });
  expect(document.body.textContent).toContain("Added");
  expect(get("[data-direct-suggest]")).toBeNull();
});

it("uses the listener port for manual setup, even for wildcard profiles and IPv6 binds", async () => {
  await offer({ ...published, profiles: [{ ...profile, origins: [] }, { ...spare, bind: "[::]:9443", origins: [] }] });
  press("manual");
  expect(field("port").value).toBe("8443");
  fill("profile", "office");
  expect(field("port").value).toBe("9443");
  fill("port", "443");
  fill("host", "remote.example.com");
  expect(field("port").value).toBe("443");
  setup.mockResolvedValueOnce({ ok: false });
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-save]").textContent).toBe("Save anyway"));
  expect(document.body.textContent).toContain("9443");
  expect(get("[data-direct-result]").textContent).toContain("443");
  expect(get("[data-direct-test]").classList.contains("primary")).toBe(true);
  expect(get("[data-direct-save]").classList.contains("primary")).toBe(false);
});

it("can’t override failed network verification by typing a published address", async () => {
  await offer();
  press("manual");
  fill("host", "desk.example");
  fill("port", "8443");
  setup.mockResolvedValueOnce({ ok: false });
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-test]").disabled).toBe(false));
  expect(get("[data-direct-save]").disabled).toBe(true);
  expect(document.body.textContent).not.toContain("Save anyway");
});

it.each([
  ["dns", /name/i], ["port", /nothing answered/i], ["tls", /certificate/i],
  ["unreachable", /couldn’t reach/i], ["listener", /listen/i], ["profile", /certificate/i],
  ["changed", /changed/i], ["certificate_expired", /expired/i], ["unrecognized", /couldn’t verify/i],
])("explains %s without an override or raw error", async (reason, explanation) => {
  await offer();
  setup.mockResolvedValueOnce({ reason });
  press("suggest");
  await vi.waitFor(() => expect(document.body.textContent).toMatch(explanation));
  expect(document.body.textContent).toContain("Try again");
  expect(document.body.textContent).not.toMatch(/Save anyway|unrecognized|Check that Tailscale is on/);
  expect(requests()).toHaveLength(2);
});

it("asks separately to save for other devices if the browser cannot reach the verified bridge", async () => {
  await offer({ ...published, profiles: [{ ...spare, origins: [tailscale.origin] }], tailscale });
  expect(document.querySelectorAll("[data-direct-suggest]")).toHaveLength(1);
  expect(document.body.textContent).not.toMatch(/public/);
  setup.mockResolvedValueOnce({ ok: true, browser: false }).mockResolvedValueOnce({ revision: 8 });
  press("suggest");
  await vi.waitFor(() => expect(document.body.textContent).toMatch(/this browser can’t reach/i));
  expect(document.body.textContent).toContain("Check that Tailscale is on");
  expect(requests()).toHaveLength(2);
  press("save");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(requests()[2]).toMatchObject({ action: "add", profile_id: spare.id, origin: tailscale.origin });
});

it("requires public name consent before asking for a certificate and uses the resulting revision", async () => {
  await offer({ ...published, profiles: [], tailscale });
  expect(requests()).toEqual([{ action: "list" }]);
  expect(document.body.textContent).toMatch(/name public/);
  setup.mockResolvedValueOnce({
    ...published, revision: 8, profiles: [{ ...spare, bind: tailscale.bind, origins: [tailscale.origin] }],
  }).mockResolvedValueOnce({ ok: true, browser: true }).mockResolvedValueOnce({ revision: 9 });
  press("suggest");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(requests()[1]).toEqual({ action: "tailscale", revision: 7, ...tailscale, accept_public_name: true });
  expect(requests()[2]).toMatchObject({ action: "test", revision: 8, profile_id: spare.id, origin: tailscale.origin });
  expect(requests()[3]).toMatchObject({ action: "add", revision: 8, profile_id: spare.id, origin: tailscale.origin });
});

it("never retries a write when its result is uncertain", async () => {
  await offer();
  setup.mockResolvedValueOnce({ ok: true, browser: true }).mockRejectedValueOnce(new Error("sensitive details"));
  press("suggest");
  await vi.waitFor(() => expect(get("[data-direct-retry]")?.hidden).toBe(false));
  expect(document.body.textContent).not.toContain("sensitive details");
  setup.mockResolvedValueOnce({ ...published, revision: 8, addresses: [{ ...row, origin }] });
  press("retry");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Added"));
  expect(requests().map(({ action }) => action)).toEqual(["list", "test", "add", "list"]);
});

it("explains an unavailable session and can request a new list after reconnect", async () => {
  setup.mockRejectedValueOnce({ code: "disconnected" }).mockResolvedValueOnce(published);
  press("add");
  await vi.waitFor(() => expect(get("[data-direct-retry]")?.hidden).toBe(false));
  expect(document.body.textContent).toMatch(/connect/i);
  press("retry");
  await vi.waitFor(() => expect(get("[data-direct-suggest]")).not.toBeNull());
  expect(requests()).toEqual([{ action: "list" }, { action: "list" }]);
});

it("never offers an override for an unchanged saved address", async () => {
  setup.mockResolvedValueOnce({ ...published, addresses: [row] }).mockResolvedValueOnce({ ok: false });
  press("manage");
  await vi.waitFor(() => expect(get("[data-direct-edit]")).not.toBeNull());
  press("edit");
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-test]").disabled).toBe(false));
  expect(get("[data-direct-save]").disabled).toBe(true);
  expect(document.body.textContent).not.toContain("Save anyway");
});

it("requires a fresh public-name decision after Tailscale permission is denied", async () => {
  const listing = { ...published, profiles: [], tailscale };
  await offer(listing);
  setup.mockResolvedValueOnce({ reason: "tailscale_permission" }).mockResolvedValueOnce(listing);
  press("suggest");
  await vi.waitFor(() => expect(document.body.textContent).toContain("TS_PERMIT_CERT_UID"));
  press("retry");
  await vi.waitFor(() => expect(get("[data-direct-suggest]")).not.toBeNull());
  expect(requests().map(({ action }) => action)).toEqual(["list", "tailscale", "list"]);
});

it("leads with the Tailscale remedy if there is no manual profile", async () => {
  setup.mockResolvedValueOnce({ ...published, profiles: [], tailscale: { reason: "tailscale_https" } });
  press("add");
  await vi.waitFor(() => expect(document.body.textContent).toContain("Enable HTTPS"));
  expect(get("[data-direct-retry]").hidden).toBe(false);
  expect(get("[data-direct-manual]")).toBeNull();
});

const renewable = {
  ...published,
  profiles: [{ ...profile, bind: tailscale.bind, origins: [tailscale.origin], used_by: [row.id] }],
  addresses: [{ ...row, origin: tailscale.origin }],
  tailscale: { ...tailscale, renew_id: row.id },
};
const managed = {
  ...renewable, revision: 8, addresses: [{ ...renewable.addresses[0], managed: true }], tailscale: undefined,
};

async function openRenewal(mode) {
  setup.mockResolvedValueOnce(renewable);
  press(mode);
  await vi.waitFor(() => expect(get("[data-direct-renew]")).not.toBeNull());
}

it.each(["manage", "add"])("adopts renewal for an existing route only on a single informed press in %s", async (mode) => {
  await openRenewal(mode);
  const button = get("[data-direct-renew]");
  expect(button.textContent).toBe("Turn on automatic renewal");
  const detail = button.closest(".direct-address").textContent;
  expect(detail).toMatch(/full name public/);
  expect(detail).toMatch(/replace.*certificate/);
  expect(detail).toMatch(/keep.*files/);
  expect(detail).toMatch(/reconnect/);
  if (mode === "add") expect(detail).toContain("Added");
  expect(get("[data-direct-suggest]")).toBeNull();
  expect(requests()).toEqual([{ action: "list" }]);
  const { resolve, promise } = Promise.withResolvers();
  setup.mockReturnValueOnce(promise);
  button.click();
  button.click();
  expect(confirmAction).not.toHaveBeenCalled();
  expect(requests()).toEqual([{ action: "list" },
    { action: "tailscale", revision: 7, ...tailscale, renew_id: row.id, accept_public_name: true }]);
  resolve(managed);
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(get("#editor").textContent).toContain("Automatic renewal is on");
});

it.each(["manage", "add"])("shows managed state without asking again in %s", async (mode) => {
  setup.mockResolvedValueOnce(managed);
  press(mode);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Automatic renewal is on"));
  expect(get("[data-direct-renew]")).toBeNull();
  expect(get("[data-direct-suggest]")).toBeNull();
});

it.each([
  { tailscale: { ...tailscale, renew_id: "different-id" } },
  { tailscale: { ...tailscale, origin: "https://other.example:9443", renew_id: row.id } },
  { addresses: [{ ...renewable.addresses[0], enabled: false }] },
])("doesn’t turn a stale renewal offer into an add or write: %j", async (patch) => {
  await offer({ ...renewable, ...patch });
  expect(get("[data-direct-renew]")).toBeNull();
  expect(get("[data-direct-suggest]")).toBeNull();
});

it.each([
  [{ reason: "changed" }, /settings.*changed/i],
  [{ reason: "tailscale_permission" }, /permission/],
  [{ reason: "sensitive details" }, /couldn’t verify/i],
  [renewable, /confirm/],
])("rejects an unsuccessful renewal and refreshes without replaying it: %j", async (reply, warning) => {
  await openRenewal("manage");
  setup.mockResolvedValueOnce(reply).mockResolvedValueOnce(renewable);
  press("renew");
  await vi.waitFor(() => expect(get("[data-direct-retry]").hidden).toBe(false));
  expect(get("[data-direct-status]").textContent).toMatch(warning);
  expect(document.body.textContent).not.toMatch(/sensitive details|Saved on the bridge/);
  expect(refresh).not.toHaveBeenCalled();
  expect(get("[data-direct-renew]")).toBeNull();
  press("retry");
  await vi.waitFor(() => expect(get("[data-direct-renew]")).not.toBeNull());
  expect(requests().map(({ action }) => action)).toEqual(["list", "tailscale", "list"]);
});

it("discards an in-flight renewal after dismissal", async () => {
  await openRenewal("add");
  const { resolve, promise } = Promise.withResolvers();
  setup.mockReturnValueOnce(promise);
  press("renew");
  press("close");
  expect(setup.mock.calls.at(-1)[2].signal.aborted).toBe(true);
  resolve(managed);
  await promise;
  expect(refresh).not.toHaveBeenCalled();
});
