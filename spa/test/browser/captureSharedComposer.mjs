// Capture the conversation's composer and activity panel (#261) on the
// production rail, at phone and desktop widths, and print what each state
// measured: nothing wider than the panel, and a transcript and composer that
// stay where they were when the activity panel opens.
// Run from spa/: node test/browser/captureSharedComposer.mjs <directory>
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";

const directory = process.argv[2];
if (!directory) throw new Error("Name the directory the captures go to");
await mkdir(directory, { recursive: true });

const minute = (at) => new Date(Date.UTC(2026, 8, 24, 1, at)).toISOString();
const extraItems = Array.from({ length: 24 }, (_, index) => ({ type: "message", data: {
  id: `x${index}`, sequence: index + 3, role: index % 2 ? "agent" : "user", created_at: minute(index + 3),
  body: `Note ${index + 1}. The transcript keeps its place while the activity panel opens above it.`,
} }));
const seed = (theme) => ({
  theme, extraItems,
  models: [{ id: "claude-opus-5-6", label: "Claude Opus 5.6", audio_input: true, supports_effort: true }],
  agentOver: { can_interrupt: true, model: "claude-opus-5-6", active_model: "claude-opus-5-6",
    working_time: { since: new Date(Date.now() - 13 * 3_600_000).toISOString() } },
});

/** A tone from the page's own audio graph: no microphone, nobody recorded. */
const useToneForMicrophone = () => {
  const getUserMedia = async () => {
    const context = new AudioContext();
    const tone = context.createOscillator();
    const out = context.createMediaStreamDestination();
    tone.connect(out);
    tone.start();
    return out.stream;
  };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia, addEventListener() {}, removeEventListener() {} } });
};

/** What a connected machine's catalog read leaves in the cache. */
const holdCatalog = (models) => window.__layoutModules.cache.writeCached({ deviceId: "menu-device", entityId: "", kind: "models" }, {
  default_provider: "claude_adk", providers: [{ id: "claude_adk", label: "Claude Code", efforts: ["low", "medium", "high"], models }],
});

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
  await Promise.all([[320, 640], [360, 740], [390, 844], [430, 932], [1320, 850]].map(([width, height]) =>
    session.withPage(async ({ page, basePath }) => {
      const say = async (state) => {
        await settled(page);
        const read = await measure(page);
        console.log(width, state, JSON.stringify(read));
        if (read.spilling.length) failures.push(`${width} ${state}: ${read.spilling.join(", ")}`);
        await page.screenshot({ path: join(directory, `${width}-${state}.png`) });
        return read;
      };
      page.setDefaultTimeout(8000);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.addInitScript(useToneForMicrophone);
      await page.evaluate(useToneForMicrophone);
      await mountChatMenu(page, basePath, String(width), seed(width === 360 ? "light" : "dark"));
      const rest = await say("rest");
      await page.locator('[data-floating-panel="subagents"]').click();
      const opened = await say("activity");
      if (JSON.stringify(rest) !== JSON.stringify(opened)) failures.push(`${width}: opening the activity panel moved the conversation`);
      await page.keyboard.press("Escape");
      await page.locator("#railinput").click();
      await page.keyboard.type("A draft long enough to wrap on a phone, so the box has to grow above its row of controls.");
      await say("writing");
      await page.evaluate(holdCatalog, seed().models);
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
