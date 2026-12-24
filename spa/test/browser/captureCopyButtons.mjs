// Screenshots of the copy and wrap buttons (#481) on both surfaces: laptop and
// phone, light and dark, long lines scrolling and wrapped.
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { mountConversation, mountTask } from "./copyButtonsFixture.mjs";

const directory = resolve(process.argv[2] || "/tmp/build-copy-buttons-481");
await mkdir(directory, { recursive: true });
const session = await openLayoutSession({ plugins: [deviceShim] });
try {
  for (const [surface, mount] of [["chat", mountConversation], ["task", mountTask]])
    for (const [size, viewport] of [["laptop", { width: 1180, height: 1100 }], ["phone", { width: 390, height: 1300, hasTouch: true }]])
      for (const theme of ["light", "dark"]) await session.withPage(async ({ page, basePath }) => {
        await mount(page, basePath, theme);
        for (const wrap of ["scroll", "wrap"]) {
          if (wrap === "wrap") await page.locator(".md-code-wrap:visible").nth(surface === "chat" ? 1 : 0).click();
          // The quote's inner block: its own buttons, the quote's and the message's show at once.
          if (!viewport.hasTouch) await page.locator(".md-quote .md-code").first().hover();
          await page.screenshot({ path: `${directory}/${surface}-${size}-${theme}-${wrap}.png` });
        }
      }, viewport);
} finally { await session.close(); }
console.log(directory);
