// Frames of a page in motion, for the capture scripts.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Record the page while `run` acts: every frame as a JPEG in `folder`, and
 *  `frames.txt` with their real durations, which ffmpeg's concat reads. */
export async function recordScreencast(page, folder, run) {
  const client = await page.context().newCDPSession(page);
  const shots = [];
  client.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    shots.push({ data, at: metadata.timestamp });
    client.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await client.send("Page.startScreencast", { format: "jpeg", quality: 85, everyNthFrame: 1 });
  await run();
  await client.send("Page.stopScreencast");
  await mkdir(folder, { recursive: true });
  const list = await Promise.all(shots.map(async ({ data, at }, index) => {
    const file = `${String(index).padStart(4, "0")}.jpg`;
    await writeFile(join(folder, file), Buffer.from(data, "base64"));
    return `file '${file}'\nduration ${Math.max(0.001, (shots[index + 1]?.at ?? at + 0.5) - at).toFixed(4)}`;
  }));
  await writeFile(join(folder, "frames.txt"), `${list.join("\n")}\n`);
}
