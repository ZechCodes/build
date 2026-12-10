import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { headerViewport, headerWidths, mountTaskHeaderFixture } from "./taskHeaderFixture.mjs";

const before = process.argv.includes("--before");
const output = resolve(process.argv.find((arg, index) => index > 1 && !arg.startsWith("--")) || "/tmp/task1432-evidence");
await mkdir(output, { recursive: true });
const session = await openLayoutSession({ plugins: [deviceShim] });
try {
  for (const width of headerWidths) {
    await session.withPage(async ({ page, basePath }) => {
      await mountTaskHeaderFixture(page, basePath);
      const capture = async (surface) => {
        const path = resolve(output, `${surface}-${width}.png`);
        await page.screenshot({ path, animations: "disabled" });
        console.log(path);
      };
      await capture(before ? "page-before" : "page-after");
      if (!before) {
        await page.getByRole("button", { name: /Status: In progress/i }).click();
        await page.getByRole("menu").waitFor({ timeout: 5000 });
        await capture("status-menu");
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: /Assignee:.*Header builder/i }).click();
        await page.locator("#task-assign-scrim [role=dialog]").waitFor({ timeout: 5000 });
        await capture("assignee-picker");
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: /Priority: High/i }).click();
        await page.getByRole("dialog", { name: "Task info" }).waitFor({ timeout: 5000 });
        await capture("task-info-modal");
      }
      await page.evaluate(() => window.__taskHeader.view.dispose());
    }, headerViewport(width));
  }
} finally {
  await session.close();
}
