// Read the version from the project's catalog over the available transport.

import { assetBytes, assetOpener, assetStreams, projectAsset } from "../assetStream.js";
import { mediaBodyOfBlob } from "../mediaBlob.js";
import { readPreviewAsset } from "../previewAsset.js";
import { readAsset } from "./records.js";

export const libraryImage = (mime) => mime.startsWith("image/") && !/^image\/svg\+xml\b/i.test(mime);
const sameSize = (size, expected) => {
  if (size !== expected) throw new Error("The asset changed. Try opening it again.");
};

export function libraryAssetOpener(place, id, version) {
  const open = assetOpener(place.deviceId, projectAsset(place, id, version.version));
  if (!open) return null;
  const checked = async (how) => {
    const asset = await open(how);
    if (asset.size !== version.size) {
      await asset.stream.cancel();
      sameSize(asset.size, version.size);
    }
    return asset;
  };
  if (open.save) checked.save = open.save;
  return checked;
}

/** Library cards show a passive image or only the opening bytes of a text. */
export async function readLibraryPreview(place, id, version, length, scope) {
  const open = libraryAssetOpener(place, id, version);
  if (!open) return readLegacyAsset(place, id, version, length, scope);
  const range = length < version.size ? { start: 0, end: length } : undefined;
  const asset = await open({ range, signal: scope?.signal });
  if (libraryImage(version.mime) && !libraryImage(asset.mime)) {
    await asset.stream.cancel();
    throw new Error("This asset could not be shown as an image.");
  }
  return new Blob([await assetBytes(asset)], { type: asset.mime });
}

export async function readLegacyAsset(place, id, version, length, scope) {
  const blob = await readAsset(place, id, version.version, length, scope);
  sameSize(blob.size, Math.min(length, version.size));
  return blob;
}

/** The lightbox uses the common media viewer, including its on-demand video
 * ranges. A stream refusal ends this attempt. */
export async function readLibraryMedia(place, id, version, kind, scope) {
  const locator = projectAsset(place, id, version.version);
  const shownAs = kind === "image" ? libraryImage : (mime) => mime.startsWith("video/");
  if (!assetStreams(place.deviceId, locator)) {
    const blob = await readLegacyAsset(place, id, version, Infinity, scope);
    if (!shownAs(blob.type)) throw new Error("Build can't show this kind of file. Download it instead.");
    return { body: mediaBodyOfBlob(blob) };
  }
  const asset = await readPreviewAsset(place.deviceId, locator, {
    signal: scope.signal, assertCurrent: scope.assertCurrent,
    wants: ({ mime, size }) => shownAs(mime) && size === version.size,
  });
  if (!asset || !shownAs(asset.mime)) throw new Error("Build can't show this kind of file. Download it instead.");
  sameSize(asset.size, version.size);
  if (asset.body) return asset;
  return { body: mediaBodyOfBlob(new Blob([asset.bytes], { type: asset.mime })) };
}
