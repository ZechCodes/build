import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";

const browser = await useLayoutSession();
it.each([44_100, 48_000])("keeps a 1 kHz tone at its pitch and flushes the last fraction at %i Hz", async (rate) => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { live: "src/core/dictationCapture.js" }, basePath);
    await page.evaluate((sampleRate) => {
      const button = document.createElement("button");
      document.body.append(button);
      button.textContent = "Record";
      window.result = new Promise((resolve, reject) => {
        button.onclick = async () => {
          // One audio clock. A MediaStream between independent clocks can
          // insert silence or skip cycles, especially under load.
          class ToneContext extends AudioContext {
            constructor() { super({ sampleRate }); }
            createMediaStreamSource() {
              const oscillator = this.createOscillator();
              oscillator.frequency.value = 1000;
              oscillator.start();
              return oscillator;
            }
          }
          const buffers = [];
          const capture = window.__layoutModules.live.dictationCapture((buffer) => {
            buffers.push(new Int16Array(buffer));
            if (buffers.length !== 2) return;
            setTimeout(async () => {
              await capture.finish();
              capture.close();
              const crossings = buffers[1].filter((v, i, b) => v > 0 && b[i - 1] <= 0).length;
              resolve({ crossings, sizes: buffers.map((b) => b.length) });
            }, 100);
          }, reject, ToneContext);
          capture.start();
        };
      });
    }, rate);
    await page.click("button");
    const { crossings, sizes } = await page.evaluate(() => window.result);
    expect(Math.abs(crossings - 250)).toBeLessThanOrEqual(2);
    expect(sizes.slice(0, 2)).toEqual([4000, 4000]);
    expect(sizes.at(-1)).toBeGreaterThan(0);
    expect(sizes.at(-1)).toBeLessThan(4000);
  });
}, 30000);
