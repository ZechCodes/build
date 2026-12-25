// fonts.conf gives every machine the same fonts to measure in. The app's stacks
// name families no machine here ships, and each machine's own fontconfig would
// pick a different stand-in for them (#468).

import { afterAll, beforeAll, expect, it } from "vitest";
import { mountLayout, openLayoutSession } from "./layoutHarness.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [] }); }, 60_000);
afterAll(async () => { await session?.close(); });

async function drawnFonts(page, selector) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument");
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector });
  const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
  return fonts.map((font) => font.familyName);
}

it.each([["--sans", "Liberation Sans"], ["--mono", "Liberation Mono"]])("draws %s in %s", async (stack, family) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, `<p id="sample" style="font-family:var(${stack})">build/task-controls</p>`, { basePath });
    expect(await drawnFonts(page, "#sample")).toEqual([family]);
  });
}, 60_000);
