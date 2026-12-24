// What a sent message does on the page, for the check (outgoingMotion.test.js)
// and the recording (captureOutgoingMotion.mjs) of #418.
import { mountChatMenu, settled } from "./chatMenuSeed.mjs";

export const SENDER_SIZES = {
  desktop: { width: 1320, height: 850 },
  phone: { width: 390, height: 844, hasTouch: true },
  // A phone's window with its keyboard up.
  keyboard: { width: 390, height: 508, hasTouch: true },
};

const longTranscript = Array.from({ length: 24 }, (_, index) => ({ type: "message", data: {
  id: `x${index}`, sequence: index + 3, role: index % 2 ? "agent" : "user",
  body: `Earlier message ${index + 3}.`, created_at: new Date(Date.UTC(2026, 8, 24, 1, index + 3)).toISOString(),
} }));
export const NEXT_SEQUENCE = longTranscript.length + 3;

/** The rail on a long conversation whose posts wait to be answered, with its
 *  row motions recorded. */
export async function mountSender(page, basePath, { theme = "dark", extraItems = longTranscript } = {}) {
  await mountChatMenu(page, basePath, "send", { theme, agentOver: { working: false }, extraItems, holdPosts: true });
  await recordRowMotions(page);
}

/** Write every motion of a chat row to `__rowMotions`. The day's divider
 *  arrives with the first message of the day by its own fade, and is not
 *  counted. */
export async function recordRowMotions(page) {
  await page.evaluate(() => {
    window.__rowMotions = [];
    const isRow = (element) => element.matches(".thread-items > :not(.chat-divider)");
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (keyframes, options) {
      const motion = animate.call(this, keyframes, options);
      if (isRow(this)) window.__rowMotions.push({ kind: "send", text: this.textContent.replace(/\s+/g, " "), from: keyframes[0].transform, duration: options.duration });
      return motion;
    };
    document.addEventListener("animationstart", (event) => {
      if (isRow(event.target)) window.__rowMotions.push({ kind: event.animationName, text: `${event.target.className}: ${event.target.textContent.replace(/\s+/g, " ")}` });
    }, true);
  });
}

export const rowMotions = (page) => page.evaluate(() => window.__rowMotions);

export async function pressSend(page, text) {
  await page.locator("#railinput").fill(text);
  await settled(page);
  await page.locator("#rail-composer .composer-send").click();
}

/** Send `text` and measure its row on every frame until everything is still. */
export async function sampleSend(page, text) {
  await page.locator("#railinput").fill(text);
  await settled(page);
  await page.evaluate((body) => {
    const words = body.split("\n")[0];
    const scroller = document.querySelector(".rail-body");
    const rowsOf = () => [...document.querySelectorAll(".thread-items > .user")].filter((row) => row.textContent.includes(words));
    const sample = window.__send = { frames: [], composerBottom: document.querySelector("#rail-composer .composer").getBoundingClientRect().bottom, on: true };
    const read = () => {
      const [row, ...copies] = rowsOf();
      if (row) {
        const box = row.getBoundingClientRect();
        sample.frames.push({ bottom: box.bottom, height: box.height, offset: row.offsetTop, opacity: Number(getComputedStyle(row).opacity),
          scrollHeight: scroller.scrollHeight, fromEnd: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight, copies: copies.length });
      }
      if (sample.on) requestAnimationFrame(read);
    };
    read();
  }, text);
  await page.locator("#rail-composer .composer-send").click();
  await page.waitForFunction(() => window.__send.frames.length > 2);
  await settled(page);
  return page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
    window.__send.on = false;
    resolve(window.__send);
  }))));
}
