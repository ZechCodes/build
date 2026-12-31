import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { assetServer, signInDevice } from "./assetServer.mjs";
import { downloadWorker, useDownloadWorker } from "./downloadWorker.mjs";
import { mountLayout, openLayoutSession, loadBrowserModules } from "./layoutHarness.mjs";

const MIB = 1024 * 1024;
const server = assetServer();
const recording = await readFile(new URL("../../../design/landing-review/devices-2025/desktop-animatic.webm", import.meta.url));
const picture = await readFile(new URL("../../../design/tasks-dashboard/tasks111-desktop-dark.png", import.meta.url));
// Valid media with trailing padding, so no large file is checked in.
const LARGE = Buffer.concat([recording, Buffer.alloc(12 * MIB)]);
const VIDEO = "/store/large.webm";
const IMAGE = "/store/picture.png";

let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [downloadWorker, server.plugin] }); });
afterAll(async () => { await session?.close(); });
beforeEach(() => {
  server.requests.length = 0;
  server.files.clear();
  server.files.set(VIDEO, { bytes: LARGE, etag: '"v1"', mime: "video/webm" });
  server.files.set(IMAGE, { bytes: picture, etag: '"p1"', mime: "image/png" });
});

const player = (page) => page.locator(".thread-lightbox-stage video");
const asked = (path) => server.requests.filter((request) => request.path === path);

/** One page of a file, as a bridge answers `thread.attachment` and
 *  `tasks.attachment`. */
const pageOf = ({ path, offset = 0, length }) => {
  const { bytes, mime } = server.files.get(path);
  return { path, offset, size: bytes.length, mime, content_b64: bytes.subarray(offset, offset + length).toString("base64") };
};

/** One conversation's or one task's tiles, wired the way the app wires them. */
async function mountTiles(page, basePath, { worker = true, attachments, surface = "thread" }) {
  await mountLayout(page, '<main id="thread"></main>', { basePath, styles: "body{display:block}" });
  await loadBrowserModules(page, {
    thread: "src/core/thread.js", pages: "src/core/threadAttachmentPages.js",
    tasks: "src/core/taskAttachmentTiles.js", tiles: "src/core/attachmentTiles.js",
    requests: "src/core/assetRequests.js", contexts: "src/core/deviceContexts.js",
  }, basePath);
  if (worker) await useDownloadWorker(page);
  await signInDevice(page);
  await page.exposeFunction("bridgePage", pageOf);
  await page.evaluate(({ attachments, surface }) => {
    const { thread, pages, tasks, tiles } = window.__layoutModules;
    const state = thread.createThreadState({ ownerId: "run" });
    const root = document.querySelector("#thread");
    window.paged = [];
    const call = async (method, params) => { window.paged.push(params.path); return window.bridgePage(params); };
    if (surface === "task") {
      const owner = tasks.createTaskAttachmentTiles({ deviceId: "asset-device", taskId: "task-1", call, root: () => root });
      root.innerHTML = tiles.attachmentListHtml(attachments, { stateOf: owner.stateOf, className: "task-page-attachments" });
      return owner.wire();
    }
    window.repaint = (shown = attachments) => {
      root.innerHTML = thread.threadHtml({ items: [{ type: "message", data: { id: "m", sequence: 1, role: "agent", body: "Files", created_at: "2026-01-01T00:00:00Z", attachments: shown } }] }, { threadState: state });
      thread.wireThreadAttachments(root, (path, how) => pages.fetchThreadAttachment(
        call, "run", path, true, { deviceId: "asset-device", threadId: "thread" }, how), state);
    };
    window.repaint();
  }, { attachments, surface });
}
const videoFile = { path: VIDEO, name: "large.webm", mime: "video/webm", size: LARGE.length };
const imageFile = { path: IMAGE, name: "picture.png", mime: "image/png", size: picture.length };
const withThread = (options, check) => session.withPage(async ({ page, basePath }) => {
  page.setDefaultTimeout(10_000);
  await mountTiles(page, basePath, options);
  await check(page);
}, { width: 1000, height: 760 });
const closePreview = async (page) => {
  await page.locator(".thread-lightbox-close").click();
  await page.waitForFunction(() => !document.querySelector(".thread-lightbox"));
};
/** The device comes back on a connection that cannot stream files. */
const reconnectWithoutStreams = (page) => page.evaluate(() => {
  window.__layoutModules.contexts.adoptDeviceSession({ deviceId: "asset-device", call: async () => {}, close() {} });
});
const playsFromPages = async (page) => {
  await page.waitForFunction(() => document.querySelector(".thread-lightbox-stage video")?.src.startsWith("blob:"));
  await canShowFrame(page);
  expect(await page.evaluate(() => window.paged.length)).toBe(Math.ceil(LARGE.length / MIB));
};
const openVideo = (page) => page.getByRole("button", { name: "Play large.webm" }).click();
const canShowFrame = (page) => page.waitForFunction(() =>
  document.querySelector(".thread-lightbox-stage video")?.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);

it("shows an image from one GET and repaints it without another", async () => {
  await withThread({ attachments: [imageFile] }, async (page) => {
    await page.waitForFunction(() => document.querySelector("img.thread-attachment-image")?.naturalWidth > 0);
    await page.evaluate(() => window.repaint());
    await page.waitForFunction(() => document.querySelector("img.thread-attachment-image")?.naturalWidth > 0);
    expect(asked(IMAGE)).toHaveLength(1);
    expect(await page.evaluate(() => window.paged)).toEqual([]);
  });
});

it("starts a large video from its first parts, plays past them and seeks to 70%", async () => {
  await withThread({ attachments: [videoFile] }, async (page) => {
    await openVideo(page);
    await canShowFrame(page);
    expect(await player(page).getAttribute("src")).toMatch(/^\/app\/\.media\/[\w-]+$/);
    await player(page).evaluate((video) => { video.pause(); video.currentTime = video.duration * 0.7; });
    await page.waitForFunction(() => {
      const video = document.querySelector(".thread-lightbox-stage video");
      return !video.seeking && video.currentTime > video.duration * 0.69 && video.readyState >= 2;
    });
    await player(page).evaluate((video) => video.play());
    await page.waitForFunction(() => document.querySelector(".thread-lightbox-stage video").currentTime
      > document.querySelector(".thread-lightbox-stage video").duration * 0.72);
    const [whole, ...parts] = asked(VIDEO);
    expect(whole.range).toBeUndefined();
    expect(parts.length).toBeGreaterThan(1);
    for (const { range, ifMatch } of parts) {
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range);
      expect(end - start).toBeLessThan(MIB);
      expect(ifMatch).toBe('"v1"');
    }
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
  });
});

it("reads a large video for the open player only", async () => {
  await withThread({ attachments: [videoFile] }, async (page) => {
    await openVideo(page);
    await canShowFrame(page);
    await page.locator(".thread-lightbox-close").click();
    await page.waitForFunction(() => !document.querySelector(".thread-lightbox"));
    await page.waitForTimeout(300);
    const read = asked(VIDEO).length;
    await page.evaluate(() => window.repaint());
    await page.waitForTimeout(300);
    expect(await page.locator("video.thread-attachment-video").getAttribute("src")).toBeNull();
    expect(asked(VIDEO)).toHaveLength(read);
    await openVideo(page);
    await canShowFrame(page);
  });
});

it("shows a gallery and seeks a video while a save holds one of the two reads", async () => {
  const gallery = Array.from({ length: 6 }, (_, index) => ({ ...imageFile, path: `/store/${index}.png`, name: `${index}.png` }));
  gallery.forEach(({ path }, index) => server.files.set(path, { bytes: picture, etag: `"g${index}"`, mime: "image/png", busy: index === 2 ? 1 : 0 }));
  server.files.set("/store/saved.bin", { bytes: LARGE, etag: '"s1"', mime: "application/octet-stream" });
  await withThread({ attachments: [videoFile] }, async (page) => {
    await page.evaluate(async () => {
      const { assets } = window.__layoutModules.contexts.contextFor("asset-device").session;
      const save = await assets.open({ kind: "file", path: "/store/saved.bin" });
      window.saving = save.stream.getReader();
      window.saved = (await window.saving.read()).value.byteLength;
    });
    await page.evaluate((attachments) => window.repaint(attachments), [videoFile, ...gallery]);
    await openVideo(page);
    await canShowFrame(page);
    await player(page).evaluate((video) => { video.pause(); video.currentTime = video.duration * 0.7; });
    await page.waitForFunction(() => {
      const video = document.querySelector(".thread-lightbox-stage video");
      return !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.currentTime > video.duration * 0.6;
    });
    await page.waitForFunction((count) => [...document.querySelectorAll("#thread img.thread-attachment-image")]
      .filter((image) => image.naturalWidth > 0).length === count, gallery.length);
    expect(gallery.map(({ path }) => asked(path).length)).toEqual([1, 1, 2, 1, 1, 1]);
    const saved = await page.evaluate(async () => {
      for (;;) {
        const { value, done } = await window.saving.read();
        if (done) return window.saved;
        window.saved += value.byteLength;
      }
    });
    expect(saved).toBe(LARGE.length);
    expect(asked("/store/saved.bin")).toHaveLength(1);
  });
});

it("starts a video on the first tap while every byte of it is withheld", async () => {
  await withThread({ attachments: [videoFile] }, async (page) => {
    await openVideo(page);
    await canShowFrame(page);
    await page.locator(".thread-lightbox-close").click();
    let release;
    server.files.get(VIDEO).held = new Promise((resolve) => { release = resolve; });
    await openVideo(page);
    await player(page).waitFor();
    expect(await player(page).evaluate((video) => video.readyState)).toBe(0);
    await player(page).evaluate((video) => { video.pause(); });
    await page.locator(".video-player").getByRole("button", { name: "Play", exact: true }).click();
    release();
    await page.waitForFunction(() => document.querySelector(".thread-lightbox-stage video")?.currentTime > 0.1);
  });
});

it.each([
  ["a replaced file", (file) => { file.etag = '"v2"'; }],
  ["lost access", (file) => { file.refusal = [403, "forbidden"]; }],
])("stops at %s, and reads nothing by pages", async (_name, change) => {
  await withThread({ attachments: [videoFile] }, async (page) => {
    await openVideo(page);
    await canShowFrame(page);
    await page.locator(".thread-lightbox-close").click();
    change(server.files.get(VIDEO));
    await openVideo(page);
    await page.locator('.thread-lightbox-stage .media-card[data-media-phase="failed"]').waitFor();
    expect(await page.locator(".thread-lightbox-stage").innerText()).not.toContain("can’t be played");
    expect(asked(VIDEO).at(-1).ifMatch).toBe('"v1"');
    expect(await page.evaluate(() => window.paged)).toEqual([]);
  });
});

it("ends a playing video's reads at sign-out, and a later session does not carry them on", async () => {
  await withThread({ attachments: [videoFile] }, async (page) => {
    await openVideo(page);
    await canShowFrame(page);
    const src = await player(page).getAttribute("src");
    const status = () => page.evaluate(async (src) => (await fetch(src, { headers: { Range: "bytes=0-9" } })).status, src);
    expect(await status()).toBe(206);
    // Hold a read open, so that one is certainly pending at sign-out.
    let letGo;
    server.files.get(VIDEO).held = new Promise((resolve) => { letGo = resolve; });
    const sent = asked(VIDEO).length;
    await page.evaluate((src) => { window.pending = fetch(src, { headers: { Range: "bytes=20-29" } }).then(({ status }) => status); }, src);
    await expect.poll(() => asked(VIDEO).length).toBeGreaterThan(sent);
    // Counted as the page sends them: one sent earlier may still be arriving.
    const { before, unfinished } = await page.evaluate(() => {
      window.__signOut();
      return { before: window.dispatched.length, unfinished: window.dispatched.filter((signal) => !signal.aborted).length };
    });
    expect(unfinished).toBe(0);
    letGo();
    expect(await page.evaluate(() => window.pending)).toBeGreaterThanOrEqual(400);
    expect(await status()).toBeGreaterThanOrEqual(400);
    await signInDevice(page);
    expect(await status()).toBeGreaterThanOrEqual(400);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.dispatched.length)).toBe(before);
  });
});

it("gives nothing to a page that opens a video's URL", async () => {
  await withThread({ attachments: [videoFile] }, async (page) => {
    await openVideo(page);
    await canShowFrame(page);
    const src = await player(page).getAttribute("src");
    expect(await page.evaluate(async (src) => {
      const frame = document.createElement("iframe");
      frame.src = src;
      document.body.append(frame);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return frame.contentDocument?.body?.childElementCount ?? 0;
    }, src)).toBe(0);
  });
});

it("loads the video whole where no worker can stream it", async () => {
  await withThread({ worker: false, attachments: [videoFile] }, async (page) => {
    await openVideo(page);
    await canShowFrame(page);
    expect(await player(page).getAttribute("src")).toMatch(/^blob:/);
    expect(asked(VIDEO)).toHaveLength(1);
  });
});

it("does not run a page that is stored under a video's name", async () => {
  server.files.set(VIDEO, { bytes: Buffer.from("<script>parent.ran = window.ran = true</script>"), etag: '"h1"', mime: "text/html" });
  await withThread({ attachments: [videoFile] }, async (page) => {
    await openVideo(page);
    await page.locator(".thread-lightbox-stage .media-card").waitFor();
    expect(await page.evaluate(() => window.ran)).toBeUndefined();
  });
});

for (const surface of ["thread", "task"]) {
  it(`reads a ${surface} video by pages once reconnected without streams`, async () => {
    await withThread({ attachments: [videoFile], surface }, async (page) => {
      await openVideo(page);
      await canShowFrame(page);
      await closePreview(page);
      await reconnectWithoutStreams(page);
      await openVideo(page);
      await playsFromPages(page);
    });
  });

  it(`turns an open ${surface} video to pages when its connection comes back without streams`, async () => {
    await withThread({ attachments: [videoFile], surface }, async (page) => {
      // Everything past the first part waits, and is lost with the connection.
      await page.evaluate(() => {
        const { assets } = window.__layoutModules.contexts.contextFor("asset-device").session;
        const { open } = assets;
        const lost = new Promise((_, reject) => { window.loseConnection = () => reject(new Error("connection lost")); });
        assets.open = (locator, how) => (how?.range?.start > 0 ? lost : open(locator, how));
      });
      await openVideo(page);
      await canShowFrame(page);
      await reconnectWithoutStreams(page);
      await page.evaluate(() => window.loseConnection());
      await playsFromPages(page);
    });
  });

  it(`ends a ${surface} video's read when it is closed before its first headers`, async () => {
    let answer;
    server.files.get(VIDEO).held = new Promise((resolve) => { answer = resolve; });
    await withThread({ attachments: [videoFile], surface }, async (page) => {
      try {
        await openVideo(page);
        await expect.poll(() => asked(VIDEO).length).toBe(1);
        await closePreview(page);
        expect(await page.evaluate(() => window.dispatched[0].aborted)).toBe(true);
      } finally { answer(); }
    });
  });
}

it("delivers an exact range, refuses one past the end, and retires a closed video's URL", async () => {
  await withThread({ attachments: [videoFile] }, async (page) => {
    await openVideo(page);
    await canShowFrame(page);
    const source = await player(page).getAttribute("src");
    const get = (range) => page.evaluate(async ([url, range]) => {
      const answer = await fetch(url, { headers: { Range: range } });
      return [answer.status, answer.headers.get("Content-Range"), [...new Uint8Array(await answer.arrayBuffer())]];
    }, [source, range]);
    expect(await get("bytes=16-29")).toEqual([206, `bytes 16-29/${LARGE.length}`, [...LARGE.subarray(16, 30)]]);
    expect(await get("bytes=-10")).toEqual([206, `bytes ${LARGE.length - 10}-${LARGE.length - 1}/${LARGE.length}`, [...LARGE.subarray(-10)]]);
    expect(await get(`bytes=${LARGE.length}-`)).toEqual([416, `bytes */${LARGE.length}`, []]);
    await closePreview(page);
    expect((await get("bytes=16-29"))[0]).toBe(410);
  });
});

it("keeps a whole picture when its tile is closed and reopened while it decodes", async () => {
  const bytes = Buffer.concat([picture, Buffer.alloc(12 * MIB)]);
  server.files.get(IMAGE).bytes = bytes;
  await withThread({ surface: "task", attachments: [{ ...imageFile, size: bytes.length }] }, async (page) => {
    await page.evaluate(() => {
      const held = window.heldYields = [];
      window.imageSizes = [];
      window.scheduler.yield = () => new Promise((resolve) => held.push(resolve));
      const NativeBlob = window.Blob;
      window.Blob = class extends NativeBlob {
        constructor(parts, options) {
          super(parts, options);
          if (options?.type === "image/png") window.imageSizes.push(this.size);
        }
      };
    });
    const open = () => page.getByRole("button", { name: "Open picture.png" }).click();
    await open();
    await page.waitForFunction(() => window.heldYields.length === 1);
    await closePreview(page);
    await open();
    await page.waitForFunction(() => window.heldYields.length === 2);
    // The closed load runs to its end first, then the one still wanted.
    for (const load of [0, 1]) {
      await page.evaluate((index) => {
        window.scheduler.yield = async () => {};
        window.heldYields[index]();
      }, load);
      await page.waitForFunction((made) => window.imageSizes.length === made, load + 1);
    }
    expect(await page.evaluate(() => window.imageSizes)).toEqual([bytes.length, bytes.length]);
    await page.waitForFunction(() => document.querySelector(".thread-lightbox-stage img")?.naturalWidth > 0);
  });
});
