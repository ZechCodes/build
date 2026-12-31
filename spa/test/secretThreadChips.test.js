/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { mergeThreadItems, provisionalThreadItem, threadHtml, windowFromThreadPayload } from "../src/core/thread.js";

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

  it("names a secret-only message in its compact line and retains the chip inside", () => {
    const item = sent([ref], { role: "agent", sent_to: { id: "other", name: "Reviewer" } });
    const detail = { activity: true, otherAgents: false };
    expect(labels(threadHtml({ items: [item] }, { detail }))).toEqual(["TOKEN · Environment · 1 hour after sending"]);
    expect(document.querySelector(".thread-compact-message summary").textContent).toContain("To Reviewer · TOKEN");
  });

  it("draws the frozen labels and cached status in message order, with untrusted names as text", () => {
    const name = '<img src=x onerror="bad()">';
    const secrets = [{ ...ref, name, expires_at: "2010-01-01T00:00:00Z" }, { ...ref, secret_id: "sec_two" }];
    const item = sent(secrets, { delivery_status: "failed", body: "With text" });
    const cached = { ...metadata({ id: "sec_two", name: "TOKEN", scope: "agent", ttl: null }), status: "revoked" };
    expect(labels(threadHtml({ items: [item] }, { secretMetadata: [cached] }))).toEqual([
      name + " · Environment · 1 hour after sending · Expired",
      "TOKEN · Agent · No expiry · Revoked",
    ]);
    expect(document.querySelector(".thread-message").textContent).toContain("With text");
    expect(document.querySelector(".thread-secret-chip img, [data-secret-remove]")).toBeNull();
    expect(document.querySelectorAll(".thread-secret-chip .secret-chip-icon .lucide-lock")).toHaveLength(2);
  });

  it("uses the frozen expiry until a staged grant is replaced, and copies only the public name", () => {
    const expired = { ...ref, expires_at: "2010-01-01T00:00:00Z" };
    const item = sent([expired], { role: "agent" });
    const staged = { ...metadata({ id: ref.secret_id, name: "BEFORE", scope: "agent", ttl: null }), status: "staged" };
    expect(labels(threadHtml({ items: [item] }, { secretMetadata: [staged] }))).toEqual([
      "TOKEN · Environment · 1 hour after sending · Expired",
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
  });

  it("does not leave an older secret-only outbox entry blank before its inventory loads", () => {
    const local = provisionalThreadItem({ operationId: "op", message: { secret_ids: [ref.secret_id] } });
    expect(labels(threadHtml({ items: [local] }))).toEqual(["Secret attachment"]);
  });
});
