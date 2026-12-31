// @vitest-environment jsdom
import { expect, it } from "vitest";
import { turnReading, usageMenuHtml } from "../src/core/usageReadings.js";

function show(bytes, count, limits = {}) {
  const usage = {
    plan: { name: "Preview", turn_limit_bytes: 1000, tunnel_limit: 5, ...limits },
    turn: { egress_bytes: bytes, status: "available" },
    tunnels: { count },
  };
  document.body.innerHTML = usageMenuHtml({ usage });
  return document.body.textContent;
}

it("links both readings to Insights without the plan or estimate footer", () => {
  const text = show(300, 1);
  expect(text).not.toMatch(/Preview|Estimated usage/);
  expect(text.match(/›/g)).toHaveLength(1);
  const button = document.querySelector('button[data-app-settings="insights"]');
  expect(button.querySelectorAll(".usage-line")).toHaveLength(2);
  expect(button.querySelectorAll("progress")).toHaveLength(2);
});

it("flags cached readings after a failed refresh and reports a missing snapshot once", () => {
  const usage = {
    plan: { name: "Preview", turn_limit_bytes: 1000, tunnel_limit: 5 },
    turn: { egress_bytes: 300 }, tunnels: { count: 1 },
  };
  document.body.innerHTML = usageMenuHtml({ usage, unavailable: true });
  expect(document.body.textContent).toContain("Out of date");
  expect(document.body.textContent).not.toContain("Preview");
  document.body.innerHTML = usageMenuHtml({ unavailable: true });
  expect(document.body.textContent.match(/Usage unavailable/g)).toHaveLength(1);
  expect(document.querySelector(".usage-line, progress")).toBeNull();
});

it("keeps low use quiet and warns from 80%, including an exact or exceeded limit", () => {
  expect(show(799, 3)).not.toMatch(/limit/i);
  expect(show(800, 4).match(/Near limit/g)).toHaveLength(2);
  expect(show(1000, 5).match(/At limit/g)).toHaveLength(2);
  expect(show(1100, 6).match(/Over limit/g)).toHaveLength(2);
});

it("honors zero overrides and never estimates missing usage as zero", () => {
  const zero = { turn_limit_bytes: 0, tunnel_limit: 0 };
  expect(show(25, 1, zero)).toContain("25 B of 0 B");
  expect(show(0, 0, zero)).toContain("0 of 0");
  expect(document.body.innerHTML).not.toMatch(/NaN|Infinity/);
  expect(show(null, 1)).toMatch(/unavailable/i);
  expect(show(null, 1)).not.toContain("0 B of");
});

it("omits the button until the account supports usage", () => {
  expect(usageMenuHtml()).toBe("");
  expect(usageMenuHtml({ unsupported: true })).toBe("");
  expect(usageMenuHtml({ unavailable: true })).toMatch(/unavailable/i);
});

it("does not round a near or exceeded allowance into an exact match", () => {
  const plan = { turn_limit_bytes: 10e9 };
  expect(show(9.99e9, 1, plan)).toContain("<10 GB of 10 GB");
  expect(show(10.01e9, 1, plan)).toContain(">10 GB of 10 GB");
});

it.each([
  ["limit", /monthly TURN limit.*Jan 1, 2027.*UTC/i],
  ["warning", /80%.*10 minutes.*Jan 1, 2027.*UTC/i],
  ["grace", /80%.*pause.*13:45 UTC.*10 minutes/i],
  ["retry", /couldn’t issue.*retry.*13:45 UTC/i],
  ["global", /Build.*TURN budget.*Jan 1, 2027.*UTC/i],
  ["stopped", /Build TURN is paused/],
  ["unavailable", /usage unavailable.*retry.*13:45 UTC/i],
  ["rate", /requests.*retry.*13:45 UTC/i],
  ["incomplete", /incomplete/i],
])("explains the issuer TURN decision %s", (decision, expected) => {
  const usage = {
    plan: { name: "Preview", turn_limit_bytes: 1000, tunnel_limit: 3 },
    turn: { decision, pause_at: "2026-12-31T13:45Z", near_limit: true, egress_bytes: 900, reset_at: "2027-01-01T00:00Z", retry_at: "2026-12-31T13:45Z" },
    tunnels: { count: 1 },
  };
  document.body.innerHTML = usageMenuHtml({ usage });
  if (["incomplete", "retry"].includes(decision)) expect(document.body.textContent).not.toMatch(expected);
  if (decision === "limit") {
    expect(document.body.textContent).toMatch(expected);
    expect(document.body.textContent).not.toContain("direct WebRTC");
  }
  document.body.innerHTML = turnReading(usage);
  expect(document.body.textContent).toMatch(expected);
});
