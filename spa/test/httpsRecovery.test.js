import { expect, it } from "vitest";
import { pinnedHttpsProblem } from "../src/core/httpsRecovery.js";

const pin = (origin) => ({ selectedOption: { kind: "http", origin }, selection: { kind: "http", origin } });

it("keeps Tailscale as the label and shows the selected address separately", () => {
  const model = pin("https://desk.tail1234.ts.net");
  const first = pinnedHttpsProblem(model, "http-network", "Goblin");
  expect(first.title).toBe("Can’t reach Goblin over Tailscale");
  expect(first.address).toBe("https://desk.tail1234.ts.net");
  const port = pinnedHttpsProblem(pin("https://desk.tail1234.ts.net:9443"), "http-network", "Goblin");
  expect(port.address).toBe("https://desk.tail1234.ts.net:9443");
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

it("discloses a ready tunnel before switching to Automatic from a failed pin", () => {
  const model = pin("https://desk.example");
  const describe = (state) => pinnedHttpsProblem({
    ...model, options: [{ source: "hosted", state }],
  }, "http-network").message;
  expect(describe("ready")).toContain("Automatic can use this device’s tunnel");
  expect(describe("ready")).toContain("Cloudflare");
  expect(describe("blocked")).not.toContain("tunnel");
});
