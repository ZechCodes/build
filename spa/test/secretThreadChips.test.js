/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeThreadItems, provisionalThreadItem, refreshThreadTimes, threadHtml, windowFromThreadPayload } from "../src/core/thread.js";

const metadata = ({ id, name, scope, ttl }) => ({
  secret_id: id,
  name,
  ttl_seconds: ttl,
  grant: scope === "project"
    ? { scope: "project", project_id: "project-1" }
    : { scope: "agent", agent_id: "agent-1", conversation_id: "conversation-1", generation: "thread-1" },
});

const message = (secretIds, extra = {}) => ({
  type: "message",
  data: { role: "user", body: "ship it", secret_ids: secretIds, sequence: 1, ...extra },
});

const labels = (html) => {
  document.body.innerHTML = html;
  return [...document.querySelectorAll(".thread-secret-chip")].map((chip) => chip.textContent.trim());
};

describe("thread secret metadata chips", () => {
  it("resolves sent secret ids only through supplied cached metadata", () => {
    const cached = [
      metadata({ id: "sec_project", name: "TEST_TOKEN", scope: "project", ttl: null }),
      metadata({ id: "sec_agent", name: "DEPLOY_TOKEN", scope: "agent", ttl: 3600 }),
    ];
    const item = message(["sec_project", "sec_agent"], {
      secrets: [{ secret_id: "sec_forged", name: "RAW_VALUE", scope: "project", ttl_seconds: null }],
    });

    expect(labels(threadHtml({ items: [item] }, { secretMetadata: cached }))).toEqual([
      "TEST_TOKEN · Project · No expiry",
      "DEPLOY_TOKEN · Agent · 1 hour after sending",
    ]);
    expect(threadHtml({ items: [item] })).not.toContain("RAW_VALUE");
  });

  it("does not invent a chip for an id absent from the metadata cache", () => {
    const html = threadHtml({ items: [message(["sec_missing"])] }, { secretMetadata: [] });
    expect(html).not.toContain("thread-secret-chip");
    expect(html).not.toContain("sec_missing");
  });

  it.each([
    [60, "1 minute after sending"],
    [120, "2 minutes after sending"],
    [3600, "1 hour after sending"],
    [7200, "2 hours after sending"],
    [86400, "1 day after sending"],
    [604800, "7 days after sending"],
    [90, "90 seconds after sending"],
  ])("formats a %i-second cached TTL", (ttl, expected) => {
    const cached = [metadata({ id: "sec_ttl", name: "TOKEN", scope: "agent", ttl })];
    expect(labels(threadHtml({ items: [message(["sec_ttl"])] }, { secretMetadata: cached })))
      .toEqual([`TOKEN · Agent · ${expected}`]);
  });

  it("retains secret ids on an optimistic post and reflects a newer cache snapshot", () => {
    const item = provisionalThreadItem({
      operationId: "operation-1",
      message: { body: "queued", secret_ids: ["sec_pending"] },
    });
    expect(item.data.secret_ids).toEqual(["sec_pending"]);

    const first = threadHtml({ items: [item] }, {
      secretMetadata: [metadata({ id: "sec_pending", name: "BEFORE", scope: "agent", ttl: null })],
    });
    const second = threadHtml({ items: [item] }, {
      secretMetadata: [metadata({ id: "sec_pending", name: "AFTER", scope: "project", ttl: 3600 })],
    });
    expect(labels(first)).toEqual(["BEFORE · Agent · No expiry"]);
    expect(labels(second)).toEqual(["AFTER · Project · 1 hour after sending"]);
  });
});


it("marks an available project secret that overrides an available environment name", () => {
  const project = { ...metadata({ id: "sec_project", name: "TOKEN", scope: "project", ttl: null }), status: "available" };
  const inherited = { ...project, secret_id: "sec_environment", grant: { scope: "environment", environment_id: "env" } };
  const render = entries => threadHtml({ items: [message(["sec_project", "sec_environment"])] }, { secretMetadata: entries });
  expect(render([project, inherited])).toContain("overrides environment");
  expect(render([project, { ...inherited, status: "revoked" }])).not.toContain("overrides environment");
  expect(labels(render([project, inherited]))).toContain("TOKEN · Environment · No expiry");
});

describe("frozen timeline secret references", () => {
  const ref = { name: "TOKEN", secret_id: "sec_one", scope: "environment", ttl_seconds: 3600, expires_at: null };
  const sent = (secrets, more) => ({ type: "message", data: { id: "m1", role: "user", sequence: 1, body: "", secrets, ...more } });

  const localDate = (day, hour = 13, year = 2026) => new Date(year, 5, day, hour, 11);
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(localDate(7, 12)));
  afterEach(() => vi.useRealTimers());

  it.each([
    [new Date(2026, 5, 7, 13, 11, 45), "Expires 1:11 PM"],
    [localDate(8), "Expires Jun 8 at 1:11 PM"],
    [localDate(7, 13, 2027), "Expires Jun 7, 2027 at 1:11 PM"],
    [localDate(6), "Expired Jun 6 at 1:11 PM"],
  ])("shows a local deadline from the cached message alone (%s)", (date, label) => {
    const item = sent([{ ...ref, expires_at: date.toISOString() }]);
    expect(labels(threadHtml({ items: [item] }))).toEqual([`TOKEN · Environment · ${label}`]);
    const time = document.querySelector(".thread-secret-chip time");
    expect(time.dateTime).toBe(date.toISOString());
    expect(time.title).toContain(`Jun ${date.getDate()}, ${date.getFullYear()}`);
    expect(time.title).toBe(new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "long" }).format(date));
    expect(time.getAttribute("aria-label")).toContain(time.title);
  });

  it("advances the same cached chip at expiry and at the next local midnight", () => {
    const item = sent([{ ...ref, expires_at: localDate(7).toISOString() }]);
    labels(threadHtml({ items: [item] }));
    const chip = document.querySelector(".thread-secret-chip");
    refreshThreadTimes(document, localDate(7).getTime());
    expect(chip.textContent.trim()).toBe("TOKEN · Environment · Expired 1:11 PM");
    expect(chip.querySelector("time").getAttribute("aria-label")).toMatch(/^Expired /);
    refreshThreadTimes(document, localDate(8, 0).getTime());
    expect(chip.textContent.trim()).toBe("TOKEN · Environment · Expired Jun 7 at 1:11 PM");
  });

  it("uses the current inventory deadline, server status and revoke time in seconds", () => {
    const item = sent([{ ...ref, expires_at: localDate(8).toISOString() }]);
    const entry = { ...metadata({ id: ref.secret_id, name: "TOKEN", scope: "agent", ttl: 3600 }),
      expires_at: localDate(7).getTime() / 1000 };
    const render = (fields) => labels(threadHtml({ items: [item] }, { secretMetadata: [{ ...entry, ...fields }] }));
    expect(render({ status: "available" })).toEqual(["TOKEN · Agent · Expires 1:11 PM"]);
    refreshThreadTimes(document, localDate(7, 14).getTime());
    // The inventory ages against its own server time, even if this clock runs fast.
    expect(document.querySelector(".thread-secret-chip").textContent.trim()).toBe("TOKEN · Agent · Expires 1:11 PM");
    expect(render({ status: "expired" })).toEqual(["TOKEN · Agent · Expired 1:11 PM"]);
    expect(render({ status: "revoked", revoked_at: localDate(7, 11).getTime() / 1000 }))
      .toEqual(["TOKEN · Agent · Revoked 11:11 AM"]);
    expect(document.querySelector(".thread-secret-chip time").title).toContain("11:11:00 AM");
    expect(render({ status: "available", expires_at: null, ttl_seconds: null })).toEqual(["TOKEN · Agent · No expiry"]);
  });

  it("names a secret-only message in its compact line and retains the chip inside", () => {
    const item = sent([ref], { role: "agent", sent_to: { id: "other", name: "Reviewer" } });
    const detail = { activity: true, otherAgents: false };
    expect(labels(threadHtml({ items: [item] }, { detail }))).toEqual(["TOKEN · Environment · 1 hour after sending"]);
    expect(document.querySelector(".thread-compact-message summary").textContent).toContain("To Reviewer · TOKEN");
  });

  it("draws the frozen labels and cached status in message order, with untrusted names as text", () => {
    const name = '<img src=x onerror="bad()">';
    const secrets = [{ ...ref, name, expires_at: localDate(7, 9, 2010).toISOString() }, { ...ref, secret_id: "sec_two" }];
    const item = sent(secrets, { delivery_status: "failed", body: "With text" });
    const cached = { ...metadata({ id: "sec_two", name: "TOKEN", scope: "agent", ttl: null }), status: "revoked" };
    expect(labels(threadHtml({ items: [item] }, { secretMetadata: [cached] }))).toEqual([
      name + " · Environment · Expired Jun 7, 2010 at 9:11 AM",
      "TOKEN · Agent · Revoked",
    ]);
    expect(document.querySelector(".thread-message").textContent).toContain("With text");
    expect(document.querySelector(".thread-secret-chip img, [data-secret-remove]")).toBeNull();
    expect(document.querySelectorAll(".thread-secret-chip .secret-chip-icon .lucide-lock")).toHaveLength(2);
  });

  it("uses the frozen expiry until a staged grant is replaced, and copies only the public name", () => {
    const expired = { ...ref, expires_at: localDate(7, 9, 2010).toISOString() };
    const item = sent([expired], { role: "agent" });
    const staged = { ...metadata({ id: ref.secret_id, name: "BEFORE", scope: "agent", ttl: null }), status: "staged" };
    expect(labels(threadHtml({ items: [item] }, { secretMetadata: [staged] }))).toEqual([
      "TOKEN · Environment · Expired Jun 7, 2010 at 9:11 AM",
    ]);
    expect(document.querySelector(".message-copy").dataset.copyText).toBe("TOKEN");
  });

  it("keeps only public fields in a fresh window, a merge and a durable post overlay", () => {
    const dirty = { ...ref, value: "discard-me", sealed: "discard-me" };
    const item = sent([dirty]);
    expect(windowFromThreadPayload({ items: [item] }).items[0].data.secrets).toEqual([ref]);
    expect(mergeThreadItems([], [item])[0].data.secrets).toEqual([ref]);
    const draft = { ...dirty, grant: { scope: ref.scope }, scope: { owner_id: "owner" } };
    const local = provisionalThreadItem({ operationId: "op", message: { secret_ids: [ref.secret_id], secrets: [draft] } });
    expect(local.data.secrets).toEqual([ref]);
    expect(labels(threadHtml({ items: [local] }))).toEqual(["TOKEN · Environment · 1 hour after sending"]);
    const echo = sent([{ ...ref, expires_at: localDate(7).toISOString() }], { operation_id: "op" });
    expect(labels(threadHtml({ items: mergeThreadItems([local], [echo]) }))).toEqual(["TOKEN · Environment · Expires 1:11 PM"]);
  });

  it("does not leave an older secret-only outbox entry blank before its inventory loads", () => {
    const local = provisionalThreadItem({ operationId: "op", message: { secret_ids: [ref.secret_id] } });
    expect(labels(threadHtml({ items: [local] }))).toEqual(["Secret attachment"]);
  });
});
