// Capture the composer's three shapes and the order of its row (#576): open,
// collapsed with a draft, and collapsed empty, on the agent and task chats, at
// phone and desktop widths in both themes; then the row with the agent working
// and idle, with and without a microphone.
// Run from spa/: node test/browser/captureComposerShapes.mjs <directory>
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { installClock, passCollapseDelay } from "./composerCollapse.mjs";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountTaskReply, taskReplyModules } from "./taskReplyFixture.mjs";

const directory = process.argv[2];
if (!directory) throw new Error("Name the directory the captures go to");
await mkdir(directory, { recursive: true });

const DRAFT = "Keep the header where it is, and check the drafts on a phone first.\nThen look at the long one again.";
const extraItems = Array.from({ length: 24 }, (_, index) => ({ type: "message", data: {
  id: `x${index}`, sequence: index + 3, role: index % 2 ? "agent" : "user", body: `Note ${index + 1}. The messages keep their place.`,
  created_at: new Date(Date.UTC(2026, 8, 24, 1, index + 3)).toISOString(),
} }));
const queuedItem = { type: "message", data: { id: "queued", sequence: 40, role: "user", body: "A message that waits for the agent.",
  delivery_status: "queued", created_at: new Date(Date.UTC(2026, 8, 24, 1, 40)).toISOString() } };
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPhfDwAEhgGAm4h2WQAAAABJRU5ErkJggg==", "base64");
const FILES = [["whole page.png", "image/png"], ["trace.json", "application/json"], ["a report.pdf", "application/pdf"]]
  .map(([name, mimeType]) => ({ name, mimeType, buffer: PIXEL }));
const chatSeed = ({ files = false, theme, listens = true, working = true, label = "Claude Opus 5.6" }) => ({
  theme, extraItems: files ? [...extraItems, queuedItem] : extraItems,
  models: [{ id: "m1", label, audio_input: listens, supports_effort: true }],
  agentOver: { model: "m1", active_model: "m1", working, can_interrupt: working,
    ...(working ? { working_time: { since: new Date(Date.now() - 754_000).toISOString() } } : {}) },
});
const CHAT = { name: "chat", root: "#rail-composer", mount: (page, basePath, look) => mountChatMenu(page, basePath, "shapes", chatSeed(look)) };
const TASK = { name: "task", root: "[data-task-composer]", mount: (page, basePath, look) => mountTaskReply(page, basePath, look) };
const PHONE = [390, 844];
const DESKTOP = [1320, 850];

const shapeCases = [CHAT, TASK].flatMap((surface) => [PHONE, DESKTOP].flatMap((size) =>
  ["dark", "light"].map((theme) => ({ surface, size, look: { theme }, name: `shape-${surface.name}-${size[0]}-${theme}` }))));
/** With files above the box and a message still queued. */
const fileCases = [CHAT, TASK].flatMap((surface) => [PHONE, DESKTOP].map((size) =>
  ({ surface, size, look: { theme: "dark", files: true }, name: `files-${surface.name}-${size[0]}` })));
const ROWS = {
  "working-mic": {}, "working-nomic": { listens: false }, "idle-mic": { working: false }, "idle-nomic": { working: false, listens: false },
  "long-model": { label: "Internal Research Preview Extended Context Model 5.6" },
};
const rowCases = [[320, 640], PHONE, DESKTOP].flatMap((size) => Object.entries(ROWS).map(([row, look]) =>
  ({ surface: CHAT, size, look: { theme: "dark", ...look }, name: `row-${size[0]}-${row}` })));

const session = await openLayoutSession({ moduleGroups: [...chatMenuModuleGroups.map(Object.values), Object.values(taskReplyModules)] });

async function capture({ surface, size: [width, height], look, name }, act) {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await installClock(page);
    await surface.mount(page, basePath, look);
    const { x, y, width: across } = await page.locator(`${surface.root} .composer`).boundingBox();
    // The composer with the messages above it.
    const clip = { x: Math.max(0, x - 14), y: y - 150, width: Math.min(across + 28, width), height: height - y + 150 };
    await act(page, async (state) => {
      await settled(page);
      await page.screenshot({ path: join(directory, `${name}-${state}.png`), clip });
    });
  }, { width, height, deviceScaleFactor: 2, reducedMotion: "reduce", hasTouch: width <= 640 });
}

async function captureShapes(page, shoot, { surface: { root }, look }) {
  if (look.files) await page.locator(`${root} input[type=file]`).setInputFiles(FILES);
  await shoot("3-empty");
  const field = page.locator(`${root} textarea:visible`).first();
  await field.fill(DRAFT);
  await shoot("1-open");
  await field.evaluate((input) => input.blur());
  await passCollapseDelay(page);
  await shoot("2-draft");
}

try {
  for (const one of [...shapeCases, ...fileCases]) await capture(one, (page, shoot) => captureShapes(page, shoot, one));
  for (const one of rowCases) await capture(one, (page, shoot) => shoot("rest"));
} finally {
  await session.close();
}
