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
  fill("port", "8443");
  expect(get("[data-direct-save]").disabled).toBe(true);
  setup.mockResolvedValueOnce({ ok: true });
  press("test");
  await vi.waitFor(() => expect(get("[data-direct-save]").disabled).toBe(false));
  setup.mockResolvedValueOnce({ ...listing, revision: 8 });
  press("save");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(setup.mock.calls.at(-1)[1]).toEqual({
    action: "add", origin: row.origin + ":8443", profile_id: "home", revision: 7, accept_direct: true,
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
  expect(registeredElsewhere).toHaveBeenCalledWith(row.origin);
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
