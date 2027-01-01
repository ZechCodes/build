import { expect, test, vi } from "vitest";
import { directHttpsSetup } from "../src/directHttpsSetup.js";

const { call, device } = vi.hoisted(() => ({
  call: vi.fn(), device: {id:"id", transport_public_key_b64:"key", pairing_generation:"ab".repeat(32)},
}));
vi.mock("../src/appState.js", () => ({App:{accountEpoch:1, devices:[device]}}));
vi.mock("../src/core/deviceContexts.js", () => ({knownDeviceContext: () => ({call})}));
vi.mock("@build/secure-transport", () => ({
  authorizeConnectionSetup: async ({approve}) => {
    await approve("digest");
    return {sealed:"envelope",open: (s) => s === "reply", dispose() {}};
  },
}));

test("each operation gets its own approval and the issuer never receives the origin", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({token:"token",challenge_id:"id"})));
  try {
    for (const nonce of ["one","two"]) {
      call.mockResolvedValueOnce({nonce}).mockResolvedValueOnce({pending:true}).mockResolvedValueOnce({sealed:"reply"});
      expect(await directHttpsSetup("id",{action:"test",origin:"https://home.example"})).toBe(true);
      expect(call).toHaveBeenLastCalledWith("connections.setup", {phase:"poll",nonce}, expect.anything());
      const [url, args] = fetch.mock.calls.at(-1);
      expect(url).toBe("/api/devices/id/connection-setup");
      expect(JSON.parse(args.body)).toEqual({pairing_generation:device.pairing_generation,digest:"digest"});
      expect(args.redirect).toBe("error");
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
