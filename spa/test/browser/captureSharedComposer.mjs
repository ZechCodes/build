// Capture the conversation's composer and activity panel (#261) on the
// production rail, at phone and desktop widths, and print what each state
// measured: nothing wider than the panel, and a transcript and composer that
// stay where they were when the activity panel opens.
// Run from spa/: node test/browser/captureSharedComposer.mjs <directory>
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { useToneForMicrophone } from "./toneMicrophone.mjs";

const directory = process.argv[2];
if (!directory) throw new Error("Name the directory the captures go to");
await mkdir(directory, { recursive: true });

const minute = (at) => new Date(Date.UTC(2026, 8, 24, 1, at)).toISOString();
const extraItems = Array.from({ length: 24 }, (_, index) => ({ type: "message", data: {
  id: `x${index}`, sequence: index + 3, role: index % 2 ? "agent" : "user", created_at: minute(index + 3),
  body: `Note ${index + 1}. The transcript keeps its place while the activity panel opens above it.`,
} }));
const model = (id, label) => ({ id, label, audio_input: true, supports_effort: true });
const seed = (theme, label = "Claude Opus 5.6") => ({
  theme, extraItems,
  models: [model("claude-opus-5-6", label), model("claude-sonnet-5-6", "Claude Sonnet 5.6"), model("claude-haiku-5-5", "Claude Haiku 5.5")],
  agentOver: { can_interrupt: true, model: "claude-opus-5-6", active_model: "claude-opus-5-6",
    working_time: { since: new Date(Date.now() - 13 * 3_600_000).toISOString() } },
});

/** The longest a name and a clock get: a custom model, and a turn left for weeks. */
const longSeed = () => {
  const read = seed("dark", "Internal Research Preview Extended Context Model 5.6");
  read.agentOver.working_time = { since: new Date(Date.now() - 1234 * 3_600_000).toISOString() };
  return read;
};

const insideWindow = (page, selector) => page.evaluate((wanted) => {
  const { left, right, top, bottom } = document.querySelector(wanted).getBoundingClientRect();
  return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
}, selector);

const measure = (page) => page.evaluate(() => {
  const box = (selector) => { const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect(); return [x, y, width, height].map(Math.round); };
  const panel = document.querySelector("#rail-panel");
  const edge = panel.getBoundingClientRect();
  const spilling = [...panel.querySelectorAll("#rail-composer *, #rail-activity *")]
    .filter((item) => item.getClientRects().length && !item.closest(".visually-hidden, .composer-previews, svg"))
    .filter((item) => { const { left, right } = item.getBoundingClientRect(); return right > edge.right + 1 || left < edge.left - 1; })
    .map((item) => item.className || item.tagName);
  return { composer: box("#rail-composer .composer"), scrollTop: Math.round(document.querySelector("#rail-body").scrollTop), spilling };
});

const session = await openLayoutSession({ moduleGroups: chatMenuModuleGroups.map(Object.values) });
const failures = [];
try {
  await Promise.all([[320, 640], [360, 740], [390, 844], [430, 932], [1320, 850], [320, 640, "long"], [1320, 850, "long"]].map(([width, height, long]) =>
    session.withPage(async ({ page, basePath }) => {
      const name = long ? `${width}-long` : String(width);
      const seeded = long ? longSeed() : seed(width === 360 ? "light" : "dark");
      const say = async (state) => {
        await settled(page);
        const read = await measure(page);
        console.log(JSON.stringify({ name, state, ...read }));
        if (read.spilling.length) failures.push(`${name} ${state}: ${read.spilling.join(", ")}`);
        await page.screenshot({ path: join(directory, `${name}-${state}.png`) });
        return read;
      };
      page.setDefaultTimeout(8000);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.addInitScript(useToneForMicrophone);
      await page.evaluate(useToneForMicrophone);
      await mountChatMenu(page, basePath, name, seeded);
      const rest = await say("rest");
      await page.locator('[data-floating-panel="subagents"]').click();
      const opened = await say("activity");
      if (JSON.stringify(rest) !== JSON.stringify(opened)) failures.push(`${name}: opening the activity panel moved the conversation`);
      await page.keyboard.press("Escape");
      await page.locator(".composer-model-button").click();
      await say("model");
      if (await page.locator(".composer-settings input[name=composer-model]").count() !== seeded.models.length) failures.push(`${name}: the settings miss a model`);
      if (!await insideWindow(page, ".composer-settings")) failures.push(`${name}: the model settings leave the window`);
      await page.keyboard.press("Escape");
      await page.locator("#railinput").click();
      await page.keyboard.type("A draft long enough to wrap on a phone, so the box has to grow above its row of controls.");
      await say("writing");
      await page.locator("#rail-composer .composer-mic").click();
      await page.waitForTimeout(1200);
      await say("recording");
      await page.locator("#railsend").click();
      await page.waitForSelector("#rail-composer [data-voice=play]");
      await say("review");
    }, { width, height })));
} finally {
  await session.close();
}
if (failures.length) { console.error(failures.join("\n")); process.exitCode = 1; }
