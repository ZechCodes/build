import { assetBytes } from "./assetStream.js";
import { base64OfBytes } from "./base64.js";

/** The asset service hashes the same file version the JSON range names. */
export async function assetEtag(version) {
  if (!version || version === "whole") return undefined;
  if (version.startsWith('"')) return version;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(version));
  return '"' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") + '"';
}

export async function fileAssetPage(open, { offset, bytes, version, signal, reportMove = true }) {
  const etag = await assetEtag(version);
  try {
    signal?.throwIfAborted();
    const asset = await open({ range: { start: offset, end: offset + bytes }, etag, signal });
    const body = await assetBytes(asset);
    signal?.throwIfAborted();
    return {
      of: etag ? version : asset.etag,
      offset, end: offset + body.length, total: asset.size, body: base64OfBytes(body),
    };
  } catch (error) {
    // A mounted viewer restarts at the first page when its cached prefix
    // moved. A store in the middle of a read retries the entire version.
    if (reportMove && offset > 0 && error.code === "asset_changed") return { of: null };
    throw error;
  }
}
