// Record a message travelling from the composer to its row (#418), at desktop
// and phone sizes, with the keyboard up and under reduced motion.
// Run from spa/: node test/browser/captureOutgoingMotion.mjs <directory>
import { join } from "node:path";
import { chatMenuModuleGroups } from "./chatMenuSeed.mjs";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountSender, rowMotions, sampleSend, SENDER_SIZES } from "./outgoingMotionProbe.mjs";
import { recordScreencast } from "./screencast.mjs";

const directory = process.argv[2];
if (!directory) throw new Error("Name the directory the captures go to");

const CASES = [["desktop", "no-preference"], ["phone", "no-preference"], ["keyboard", "no-preference"], ["phone", "reduce"]];
const MESSAGES = ["Looks good, ship it", "One more thing:\nplease check the phone layout\nwith the keyboard up"];

const session = await openLayoutSession({ moduleGroups: chatMenuModuleGroups.map(Object.values) });
try {
  // One at a time: a busy page would drop frames.
  for (const [size, reducedMotion] of CASES) await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion });
    await mountSender(page, basePath);
    const name = reducedMotion === "reduce" ? `${size}-reduced` : size;
    await recordScreencast(page, join(directory, name), async () => {
      for (const message of MESSAGES) {
        const { frames, composerBottom } = await sampleSend(page, message);
        console.log(JSON.stringify({ name, composerBottom, bottoms: frames.map((frame) => Math.round(frame.bottom)) }));
        await page.waitForTimeout(500);
      }
    });
    console.log(JSON.stringify({ name, motions: await rowMotions(page) }));
  }, SENDER_SIZES[size]);
} finally {
  await session.close();
}
