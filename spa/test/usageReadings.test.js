// @vitest-environment jsdom
import { expect, it } from "vitest";
import { usageMenuHtml } from "../src/core/usageReadings.js";

function show(bytes, count, limits = {}) {
  const usage = {
    plan: { name: "Preview", turn_limit_bytes: 1000, tunnel_limit: 5, ...limits },
    turn: { egress_bytes: bytes, status: "available" },
    tunnels: { count },
  };
  document.body.innerHTML = usageMenuHtml({ usage });
  return document.body.textContent;
}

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
