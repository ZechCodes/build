import { expect, it } from "vitest";
import { pinnedHttpsProblem } from "../src/core/httpsRecovery.js";

const pin = (origin) => ({ selectedOption: { kind: "http", origin }, selection: { kind: "http", origin } });

it("names the effective port during retries and only suggests Tailscale for its own domain", () => {
  const model = pin("https://desk.tail1234.ts.net");
  const first = pinnedHttpsProblem(model, "http-network");
  expect(first.title).toContain("desk.tail1234.ts.net:443");
  expect(first.message).toContain("Tailscale");
  const elsewhere = pinnedHttpsProblem(pin("https://desk.ts.net.example:8443"), "http-network");
  expect(elsewhere.title).toContain("desk.ts.net.example:8443");
  expect(elsewhere.message).not.toMatch(/Tailscale|port/i);
  expect(pinnedHttpsProblem(model, "http-auth").message).toMatch(/account/);
  expect(pinnedHttpsProblem(model, "http-auth").message).not.toMatch(/Tailscale/);
});

it("never offers pin recovery for Automatic, a changed route or a different transport", () => {
  const model = pin("https://desk.example");
  expect(pinnedHttpsProblem({ ...model, selectedOption: null }, "http-network")).toBeNull();
  expect(pinnedHttpsProblem({ ...model, selection: { kind: "blocked" } }, "http-network")).toBeNull();
  expect(pinnedHttpsProblem({ ...model, needsConsent: true }, "http-network")).toBeNull();
  expect(pinnedHttpsProblem(model, "transport-change")).toBeNull();
  expect(pinnedHttpsProblem(model, null)).toBeNull();
});
