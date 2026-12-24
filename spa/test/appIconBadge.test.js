import { beforeEach, describe, expect, it, vi } from "vitest";
import { alertOf, cacheAlertSupport } from "./alertsFixture.js";
import { writeAlerts } from "../src/core/alertCache.js";
import { attentionAlertsOn } from "../src/core/alertStore.js";

const AT = "2026-12-23T09:00:00Z";
const LATER = Date.parse("2026-12-23T10:00:00Z");
const row = (fields) => ({ kind: "agent", deviceId: "icon", agentId: "agent-1", unreadCount: 0, lastMessageMs: Date.parse(AT), ...fields });

async function hold(...alerts) {
  await writeAlerts("icon", alerts);
  await vi.waitFor(() => expect(attentionAlertsOn("icon")).toHaveLength(alerts.filter(({ holder }) => holder.kind === "user").length));
}

describe("the app icon's number", () => {
  let badge;
  beforeEach(async () => {
    vi.resetModules();
    badge = await import("../src/core/appIconBadge.js");
  });
  const count = (rows) => badge.appIconCount({ rows, deviceIds: ["icon"], totalUnread: rows.reduce((sum, one) => sum + one.unreadCount, 0) });

  it("writes the number, clears it at zero, and says each once", () => {
    const navigator = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
    [3, 3, 0].forEach((number) => badge.paintAppIcon(number, navigator));
    expect(navigator.setAppBadge.mock.calls).toEqual([[3]]);
    expect(navigator.clearAppBadge).toHaveBeenCalledTimes(1);
  });

  it("tries again after a refusal, and does nothing without the API", async () => {
    const navigator = { setAppBadge: vi.fn(async () => { throw new Error("no"); }), clearAppBadge: vi.fn() };
    badge.paintAppIcon(2, navigator);
    await new Promise((resolve) => { setTimeout(resolve); });
    badge.paintAppIcon(2, navigator);
    expect(navigator.setAppBadge).toHaveBeenCalledTimes(2);
    expect(() => badge.paintAppIcon(4, {})).not.toThrow();
  });

  it("counts unread messages and alerts, and one that is both once", async () => {
    badge = await import("../src/core/appIconBadge.js");
    const { attentionAlertsOn: fresh, loadAlerts } = await import("../src/core/alertStore.js");
    await cacheAlertSupport("icon");
    await hold(
      alertOf({ id: "icon-chat", created_at: AT }),
      alertOf({ id: "icon-task", created_at: AT, source: { kind: "task", task_id: "task-1", comment_id: "tc-1" } }),
      alertOf({ id: "icon-build", source: { kind: "agent", agent_id: "agent-1" } }),
      alertOf({ id: "icon-owner", holder: { kind: "agent", agent_id: "agent-9" } }),
    );
    await loadAlerts(["icon"]);
    expect(fresh("icon")).toHaveLength(3);

    expect(count([])).toBe(3);
    // The only unread message is the ask itself.
    expect(count([row({ unreadCount: 1 })])).toBe(3);
    // It was read; something else was said since.
    expect(count([row({ unreadCount: 1, lastMessageMs: LATER })])).toBe(4);
    expect(count([row({ unreadCount: 2, lastMessageMs: LATER })])).toBe(4);
    expect(count([row({ kind: "task", taskId: "task-1", unreadCount: 1 })])).toBe(3);
    // Another conversation's unread is its own.
    expect(count([row({ agentId: "agent-7", unreadCount: 5 })])).toBe(8);
  });
});
