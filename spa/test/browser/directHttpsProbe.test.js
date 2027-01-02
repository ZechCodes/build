import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { probe: "src/core/directHttpsProbe.js" };
const session = await useLayoutSession([], [Object.values(modules)]);

it("checks the provisional listener under the normal image policy without sending credentials", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, "", { basePath });
    await loadBrowserModules(page, modules, basePath);
    const origin = "https://desk.example:9443";
    const id = "82e35fa5-cf3b-40ba-93e4-9a3d764435f1";
    await page.context().addCookies([{ url: origin, name: "session", value: "unused", sameSite: "None", secure: true }]);
    const requests = [];
    await page.route(origin + "/**", async (route) => {
      const req = route.request();
      const headers = await req.allHeaders();
      requests.push({ url: req.url(), method: req.method(), type: req.resourceType(), headers });
      if (requests.length > 1) return route.abort("connectionrefused");
      await route.fulfill({
        headers: { "Access-Control-Allow-Origin": headers.origin, "Cache-Control": "no-store" },
        contentType: "image/gif",
        body: Buffer.from("47494638396101000100800000000000ffffff2c00000000010001000002024401003b", "hex"),
      });
    });
    const result = await page.evaluate(async ({ origin, id }) => {
      const meta = document.createElement("meta");
      meta.httpEquiv = "Content-Security-Policy";
      meta.content = "connect-src 'self'; img-src 'self' https:";
      document.head.append(meta);
      const { browserCheck } = window.__layoutModules.probe;
      return [await browserCheck(origin, id), await browserCheck(origin, crypto.randomUUID())];
    }, { origin, id });
    expect(result).toEqual([true, false]);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ method: "GET", type: "image", url: origin + "/.well-known/build-bridge/check/" + id });
    for (const { headers } of requests) {
      expect(headers.origin).toBe(new URL(page.url()).origin);
      for (const key of ["cookie", "authorization", "referer"]) expect(headers[key]).toBeUndefined();
    }
  });
});
