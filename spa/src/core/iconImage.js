// Read the dimensions before letting the browser allocate decoded pixels.
// Never trust a filename or a MIME type supplied by the file chooser.
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 25_000_000;
const invalidImage = () => new Error("Choose a valid PNG, JPEG or WebP image.");

function jpegSize(data) {
  let offset = 2;
  while (offset < data.byteLength) {
    if (data.getUint8(offset) !== 0xff) break;
    while (data.getUint8(offset) === 0xff) offset++;
    const marker = data.getUint8(offset++);
    const length = data.getUint16(offset);
    if (length < 2 || offset + length > data.byteLength) break;
    // Baseline, extended sequential and progressive start-of-frame markers.
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
      return [data.getUint16(offset + 5), data.getUint16(offset + 3)];
    }
    if ([0xda, 0xd9].includes(marker)) break;
    offset += length;
  }
  throw invalidImage();
}

function webpSize(data) {
  const chunk = data.getUint32(12);
  if (chunk === 0x56503858) { // VP8X: 24-bit canvas dimensions minus one.
    const dimension = end => 1 + (data.getUint32(end - 3, true) >>> 8);
    return [dimension(26), dimension(29)];
  }
  if (chunk === 0x5650384c && data.getUint8(20) === 0x2f) { // VP8L
    const packed = data.getUint32(21, true);
    return [1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff)];
  }
  if (chunk === 0x56503820 && (data.getUint32(22) & 0xffffff) === 0x9d012a) { // VP8
    return [data.getUint16(26, true) & 0x3fff, data.getUint16(28, true) & 0x3fff];
  }
  throw invalidImage();
}

function imageHeader(data) {
  if (data.getUint16(0) === 0xffd8) return ["image/jpeg", ...jpegSize(data)];
  if (data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a
      && data.getUint32(8) === 13 && data.getUint32(12) === 0x49484452) {
    return ["image/png", data.getUint32(16), data.getUint32(20)];
  }
  if (data.getUint32(0) === 0x52494646 && data.getUint32(8) === 0x57454250) {
    return ["image/webp", ...webpSize(data)];
  }
  throw invalidImage();
}

export async function checkIconFile(file) {
  if (file.size > MAX_BYTES) throw new Error("Choose an image up to 10 MiB.");
  const bytes = await file.arrayBuffer();
  let header;
  try { header = imageHeader(new DataView(bytes)); }
  catch { throw invalidImage(); } // Includes truncated headers.
  const [type, width, height] = header;
  if (!width || !height) throw invalidImage();
  if (width * height > MAX_PIXELS) throw new Error("Choose an image up to 25 megapixels.");
  return new Blob([bytes], { type });
}

export async function readIconBitmap(file) {
  const blob = await checkIconFile(file);
  const bitmap = await createImageBitmap(blob).catch(() => { throw invalidImage(); });
  if (bitmap.width * bitmap.height <= MAX_PIXELS) return bitmap;
  bitmap.close();
  throw new Error("Choose an image up to 25 megapixels.");
}

// Encode only at save time. Panning updates a local thumbnail without
// serializing a new image on every pointer movement.
export function encodeIconImage(canvas) {
  const png = canvas.toDataURL("image/png").split(",")[1];
  if (!png || png.length > 96 * 1024 * 4 / 3) throw new Error("Could not shrink this icon to 96 KiB.");
  return { kind: "image", png_base64: png };
}
