// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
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
