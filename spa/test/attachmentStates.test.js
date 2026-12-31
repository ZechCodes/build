import { expect, it, vi } from "vitest";
import { createAttachmentStates } from "../src/core/attachmentStates.js";

const PATH = "/store/a.png";
/** A read that stays out until its signal ends it, or `land` answers it. */
function heldRead() {
  const read = { asked: 0, signal: null, land: null };
  read.load = (signal) => new Promise((resolve, reject) => {
    read.asked += 1;
    read.signal = signal;
    read.land = resolve;
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  return read;
}
const closed = () => {
  const view = new AbortController();
  return { signal: view.signal, close: () => view.abort(new DOMException("closed", "AbortError")) };
};

it("ends a read nobody waits for, and asks afresh after", async () => {
  const states = createAttachmentStates();
  const read = heldRead();
  const view = closed();
  const wanted = states.loadAttachment(PATH, read.load, view.signal);
  await vi.waitFor(() => expect(read.asked).toBe(1));
  const abandoned = read.signal;
  view.close();
  await expect(wanted).rejects.toThrow("closed");
  expect(abandoned.aborted).toBe(true);
  const again = states.loadAttachment(PATH, read.load);
  expect(read.asked).toBe(2);
  read.land("bytes");
  expect(await again).toBe("bytes");
});

it("keeps a shared read while a save or another view still needs it", async () => {
  const states = createAttachmentStates();
  const read = heldRead();
  const [first, second] = [closed(), closed()];
  const one = states.loadAttachment(PATH, read.load, first.signal);
  const two = states.loadAttachment(PATH, read.load, second.signal);
  const save = states.loadAttachment(PATH, read.load);
  first.close();
  second.close();
  await expect(one).rejects.toThrow("closed");
  await expect(two).rejects.toThrow("closed");
  expect(read.signal.aborted).toBe(false);
  read.land("bytes");
  expect(await save).toBe("bytes");
  expect(read.asked).toBe(1);
});

it("does not ask for a view that has already closed", async () => {
  const states = createAttachmentStates();
  const read = heldRead();
  const view = closed();
  view.close();
  await expect(states.loadAttachment(PATH, read.load, view.signal)).rejects.toThrow("closed");
  expect(read.asked).toBe(0);
});

it("ends every read and its own signal when its owner goes", async () => {
  const states = createAttachmentStates();
  const read = heldRead();
  const save = states.loadAttachment(PATH, read.load);
  const view = states.loadAttachment(PATH, read.load, closed().signal);
  expect(states.attachmentSignal.aborted).toBe(false);
  states.disposeAttachments();
  expect(states.attachmentSignal.aborted).toBe(true);
  await expect(save).rejects.toThrow();
  await expect(view).rejects.toThrow();
});

it("lets go of a video its connection can no longer play", async () => {
  const states = createAttachmentStates();
  let playable = true;
  const large = { path: PATH, size: 50_000_000, mime: "video/webm" };
  const video = { mime: large.mime, body: { playable: () => playable } };
  states.rememberAttachment(PATH, video);
  expect(states.attachment(PATH)).toBe(video);
  expect(states.wantsBytes(large)).toBe(true);
  playable = false;
  expect(states.wantsBytes(large)).toBe(false);
  expect(await states.loadAttachment(PATH, () => "pages")).toBe("pages");
  expect(states.attachment(PATH)).toBeUndefined();
});
