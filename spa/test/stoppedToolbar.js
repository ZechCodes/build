// A toolbar left running outlives its test: a cache read that lands after the
// file's document is gone still tries to draw, and fails the whole run with
// "document is not defined" (#1958).
import { expect } from "vitest";

const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setTimeout(done, 0));
};

/** Empty the toolbar and announce a cache change that a running one draws on.
 *  Call it last in a teardown, before the document is replaced. */
export async function expectToolbarStopped() {
  const { writeCached } = await import("../src/core/localCache.js");
  const host = document.querySelector("#toolbar");
  host.replaceChildren();
  await writeCached({ deviceId: "late-device", entityId: "", kind: "environment-support" }, { list: true });
  await settle();
  expect(host.childElementCount).toBe(0);
}
