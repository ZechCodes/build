// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchIceServers } from "../src/api.js";
import { dismissAllNotices } from "../src/core/notify.js";

it("keeps STUN and reports only the current account's TURN decision without credentials", async () => {
  const identity = document.createElement("meta");
  identity.name = "build-account-id";
  identity.content = "00000000-0000-4000-8000-000000000883";
  document.head.append(identity);
  const stun = [{ urls: ["stun:stun.example"] }];
  const response = decision => ({
    ok: true, json: async () => ({
      iceServers: stun,
      turn_notice: { decision, reset_at: "2027-01-01T00:00Z", detail: "never-display" },
    }),
  });
  const fetch = vi.fn().mockResolvedValue(response("limit"));
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(fetchIceServers("one")).resolves.toEqual(stun);
    await fetchIceServers("two");
    expect(document.querySelectorAll(".notice")).toHaveLength(1);
    expect(document.body.textContent).toMatch(/monthly TURN limit.*Jan 1, 2027.*UTC.*direct WebRTC/i);
    expect(document.body.textContent).not.toContain("never-display");
    dismissAllNotices();
    fetch.mockResolvedValue(response("global"));
    const late = fetchIceServers("one");
    identity.remove();
    expect(await late).toEqual(stun);
    expect(document.querySelectorAll(".notice")).toHaveLength(0);
  } finally {
    identity.remove();
    dismissAllNotices();
    vi.unstubAllGlobals();
  }
});

describe("TURN pop-up frequency", () => {
  let notices;
  let dismiss;
  const signIn = suffix => {
    document.head.innerHTML = `<meta name="build-account-id" content="00000000-0000-4000-8000-000000000${suffix}">`;
  };
  const show = (decision, fields) => {
    dismiss();
    notices.captureTurnNotice()(decision && { decision, ...fields });
    return document.querySelectorAll(".notice").length;
  };
  async function reload() {
    (await import("../src/core/notify.js")).dismissAllNotices();
    vi.resetModules();
    notices = await import("../src/core/turnNotice.js");
    dismiss = (await import("../src/core/notify.js")).dismissAllNotices;
  }
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T23:00Z"));
    localStorage.clear();
    signIn("884");
    await reload();
  });
  afterEach(async () => {
    (await import("../src/core/notify.js")).dismissAllNotices();
    document.head.replaceChildren();
    vi.useRealTimers();
    localStorage.clear();
  });

  it.each(["incomplete", "retry"])("keeps %s in the detail views only", decision => {
    expect(show(decision, { retry_at: "2026-12-30T23:00:30Z" })).toBe(0);
    expect(notices.turnDetailsText()).toMatch(/incomplete|couldn’t issue/);
    show();
    expect(notices.turnDetailsText()).toBe("");
  });

  it("expires a temporary retry in a mounted detail view", () => {
    const paint = vi.fn();
    const dispose = notices.watchTurnDetails(paint);
    show("retry", { retry_at: "2026-12-30T23:00:30Z" });
    expect(notices.turnDetailsText()).toContain("Retry after");
    signIn("885");
    expect(notices.turnDetailsText()).toBe("");
    signIn("884");
    paint.mockClear();
    vi.advanceTimersByTime(30_000);
    expect(paint).toHaveBeenCalled();
    expect(notices.turnDetailsText()).toBe("");
    dispose();
  });

  it("shares a UTC daily reminder across reloads and advisories, separately per account", async () => {
    expect(show("grace", { pause_at: "2026-12-31T08:00Z" })).toBe(1);
    vi.advanceTimersByTime(600_000);
    expect(show("warning")).toBe(0);
    await reload();
    expect(show("grace", { pause_at: "2026-12-31T09:00Z" })).toBe(0);
    expect(show("grace", { pause_at: "2026-12-31T07:00Z" })).toBe(1);
    vi.advanceTimersByTime(600_000);
    signIn("885");
    expect(show("warning")).toBe(1);
    signIn("884");
    vi.advanceTimersByTime(600_000);
    expect(show("warning")).toBe(0);
    vi.setSystemTime(new Date("2026-12-31T00:00Z"));
    expect(show("warning")).toBe(1);
  });

  it("keeps one advisory when storage is blocked and ignores older responses", () => {
    const previous = notices.captureTurnNotice();
    vi.stubGlobal("localStorage", undefined);
    try {
      expect(show("warning")).toBe(1);
      vi.advanceTimersByTime(600_000);
      expect(show("warning")).toBe(0);
      previous({ decision: "limit" });
      expect(document.querySelector(".notice")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["limit", "global", "stopped", "unavailable", "rate"])("repeats %s only on a decision change", async decision => {
    expect(show(decision)).toBe(1);
    vi.advanceTimersByTime(600_000);
    expect(show(decision, { retry_at: "2026-12-31T09:00Z" })).toBe(0);
    await reload();
    expect(show(decision)).toBe(0);
    expect(show(decision === "rate" ? "limit" : "rate")).toBe(1);
    expect(show(decision)).toBe(1);
    show();
    expect(show(decision)).toBe(1);
  });
});
