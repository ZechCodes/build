import { assetBytes, assetOpener, fileAsset } from "./assetStream.js";
import { base64OfBytes } from "./base64.js";
import { BODY_PAGE_BYTES } from "./bodyPages.js";
import { FILE_MAX_BYTES } from "./cacheLifetime.js";
import { assetEtag, fileAssetPage } from "./fileAssetPages.js";
import { fileBodyReading, isMediaPath } from "./fileViewer.js";

/** Retry the metadata and body together when a pinned read detects a rewrite. */
export async function retryFileVersion(read, fallback, active) {
  for (let attempt = 0; attempt < 3 && active(); attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (error?.code !== "asset_changed") throw error;
    }
  }
  if (active()) return fallback();
}

const canEdit = (mime, bytes) => {
  if (!(mime.startsWith("text/") || mime === "application/json" || mime === "image/svg+xml")) return false;
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
};

/** Asset GET deliberately serves text as octet-stream. A small JSON probe
 * keeps the Files MIME and pins the separately authorized body. */
export async function readFileTextAsset(deviceId, scope, path, read, signal) {
  const open = isMediaPath(path) ? null : assetOpener(deviceId, fileAsset(scope, path));
  if (!open) return null;
  signal?.throwIfAborted();
  const answer = await read({ offset: 0, bytes: 4096 });
  signal?.throwIfAborted();
  return textBody(open, answer, signal);
}

function textBody(open, answer, signal) {
  if (!answer) return null;
  const { range, content_b64: _prefix, ...file } = answer;
  const reading = fileBodyReading(file.mime);
  if (reading === "media") return null;
  if (!range?.version) {
    if (file.revision || file.truncated) return answer;
    throw new Error("The bridge did not return a file version.");
  }
  if (reading === "none") return { ...file, content_b64: "", of: range.version };
  if (file.size > FILE_MAX_BYTES) return { ...file, paged: true, of: range.version };
  return wholeText(open, file, range.version, signal);
}

async function wholeText(open, file, version, signal) {
  const etag = await assetEtag(version);
  signal?.throwIfAborted();
  const asset = await open({ etag, signal });
  if (asset.etag !== etag || asset.size !== file.size || asset.length !== file.size) {
    await asset.stream.cancel();
    throw Object.assign(new Error("The file changed while it was being opened."), { code: "asset_changed" });
  }
  const bytes = await assetBytes(asset);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  signal?.throwIfAborted();
  const revision = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const editable = canEdit(file.mime, bytes);
  return { ...file, content_b64: base64OfBytes(bytes), revision, editable, encoding: editable ? "utf-8" : null };
}

export function fileTextAssetPages(deviceId, scope, path, file, signal, reportMove = true) {
  const reading = fileBodyReading(file?.mime);
  if (!file?.of || isMediaPath(path) || reading === "media" || reading === "none") return null;
  const open = assetOpener(deviceId, fileAsset(scope, path));
  return open && ((offset, bytes = BODY_PAGE_BYTES) => fileAssetPage(open, { offset, bytes, version: file.of, signal, reportMove }));
}
