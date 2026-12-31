import { randomUUID } from "node:crypto";
import { mkdtemp, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exact, fail, identifier } from "./bridge-http-contract.mjs";

function suggestedName(value) {
  if (typeof value !== "string") fail("invalid_params");
  return value.split(/[\\/]/u).at(-1)
    .replace(/[<>:"|?*\p{Cc}\p{Bidi_Control}]/gu, "_")
    .slice(0, 180).trim().replace(/\.+$/u, "") || "download";
}

// A renderer supplies a suggestion only. A native dialog selects the path,
// and a temporary file on that volume holds uncommitted bytes.
async function saveTo(destination, copy, check) {
  let directory;
  try {
    directory = await mkdtemp(join(dirname(destination), ".build-download-"));
    check();
    const part = join(directory, "part");
    const output = await open(part, "wx", 0o600);
    try {
      await copy(output);
    } finally {
      await output.close();
    }
    check();
    await rename(part, destination);
  } catch (error) {
    if (error?.message?.startsWith("Bridge HTTP ")) throw error;
    fail("asset_save_failed");
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

async function writeChunk(output, bytes, check) {
  for (let at = 0; at < bytes.byteLength;) {
    check();
    const { bytesWritten } = await output.write(bytes, at, bytes.byteLength - at);
    if (bytesWritten <= 0) fail("asset_save_failed");
    at += bytesWritten;
  }
}

export function createBridgeAssetSaves({ assets, handleFor, chooseDestination }) {
  const pending = new Map();

  function cancel(save) {
    save.canceled = true;
    assets.close(save.owner, save.readId);
  }

  function check(save) {
    if (save.canceled) fail("canceled");
    const { opening } = handleFor(save.owner, save.handle.id);
    if (opening.opening_generation !== save.generation || opening.greeting.bridge_epoch !== save.epoch)
      fail("scope_ended");
  }

  async function copy(save, output, locator, { size, etag }) {
    check(save);
    const expected = etag === undefined ? {} : { etag };
    const result = await assets.open(save.owner, save.handle.id, save.readId, locator, expected);
    if (result.length !== size) fail("asset_changed");
    if (size === 0) return;
    for (;;) {
      check(save);
      const { bytes, done } = await assets.pull(save.owner, save.readId);
      await writeChunk(output, bytes, () => check(save));
      if (done) return;
    }
  }

  return {
    async save(owner, handleId, id, locator, options) {
      identifier(id);
      exact(options, ["name", "size", "etag"]);
      const { name, size, etag } = options;
      if (!Number.isSafeInteger(size) || size < 0) fail("invalid_params");
      const suggested = suggestedName(name);
      const handle = assets.validate(owner, handleId, locator, { etag }).handle;
      if (!chooseDestination) fail("unsupported_operation");
      if (pending.has(owner)) fail("busy");
      const save = {
        owner, id, handle, readId: randomUUID(),
        generation: handle.opening.opening_generation, epoch: handle.opening.greeting.bridge_epoch,
      };
      pending.set(owner, save);
      try {
        const destination = await chooseDestination(suggested);
        check(save);
        if (!destination) return false;
        await saveTo(destination, (output) => copy(save, output, locator, options), () => check(save));
        return true;
      } finally {
        pending.delete(owner);
        assets.close(owner, save.readId);
      }
    },
    cancel(owner, id) {
      const save = pending.get(owner);
      if (save?.id === id) cancel(save);
    },
    clear(handle) {
      const save = pending.get(handle.owner);
      if (save?.handle === handle) cancel(save);
    },
  };
}
