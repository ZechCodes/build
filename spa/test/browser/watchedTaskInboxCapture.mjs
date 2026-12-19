// Render the cold cached task Inbox in both groupings to an output directory.
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withLayoutPage } from "./layoutHarness.mjs";
import { expandInboxGroup, groupInboxBy, projectGroup } from "./inboxGrouping.mjs";
import { WATCH_DEVICE, WATCH_PROJECT, disposeWatchedTaskInbox, mountWatchedTaskInbox } from "./watchedTaskInboxSeed.mjs";

const output = resolve(process.env.CAPTURE_DIR || process.argv[2] || "/tmp/watched-task-inbox");
await mkdir(output, { recursive: true });
for (const { label, width, height, hasTouch } of [
  { label: "desktop", width: 1280, height: 600, hasTouch: false },
  { label: "phone", width: 390, height: 760, hasTouch: true },
]) {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWatchedTaskInbox(page, basePath);
    await expandInboxGroup(page.locator("[data-inbox-group=idle]"));
    const rail = page.locator("#inbox-rail");
    await rail.screenshot({ path: join(output, `watched-task-inbox-by-status-${label}.png`), animations: "disabled" });
    await groupInboxBy(page, "projects");
    await expandInboxGroup(projectGroup(page, `${WATCH_DEVICE}/${WATCH_PROJECT}`));
    await rail.screenshot({ path: join(output, `watched-task-inbox-by-project-${label}.png`), animations: "disabled" });
    await disposeWatchedTaskInbox(page);
  }, { width, height, hasTouch });
}
