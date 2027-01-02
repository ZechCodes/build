import { readIconBitmap } from "./iconImage.js";

const LIMITS = "PNG, JPEG or WebP · 10 MiB · 25 MP max";
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const clamp = (value, max) => Math.max(0, Math.min(max, value));

// Keep the center in the oriented source's pixels so zoom and drag agree
// even as the preview changes width. The square canvas is the only output.
function mountCrop(host, bitmap, changed) {
  const canvas = host.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  const zoom = host.querySelector("input[type=range]");
  const { width, height } = bitmap;
  let centerX = width / 2;
  let centerY = height / 2;
  const side = () => Math.min(width, height) / zoom.valueAsNumber;
  const draw = () => {
    const size = side();
    const x = clamp(centerX - size / 2, width - size);
    const y = clamp(centerY - size / 2, height - size);
    centerX = x + size / 2;
    centerY = y + size / 2;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, x, y, size, size, 0, 0, canvas.width, canvas.height);
    changed(canvas);
  };
  const move = (dx, dy) => {
    centerX -= side() * dx;
    centerY -= side() * dy;
    draw();
  };
  zoom.oninput = draw;
  canvas.onkeydown = event => {
    const delta = ARROWS[event.key];
    if (!delta) return;
    event.preventDefault();
    move(delta[0] / 32, delta[1] / 32);
  };
  let point;
  canvas.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    point = event;
  };
  canvas.onpointermove = event => {
    if (!point || point.pointerId !== event.pointerId) return;
    move((event.clientX - point.clientX) / canvas.clientWidth, (event.clientY - point.clientY) / canvas.clientHeight);
    point = event;
  };
  canvas.onlostpointercapture = () => { point = null; };
  draw();
}

const cropHtml = `<div class="icon-crop-area">
    <div class="icon-crop-frame"><canvas tabindex="0" width="128" height="128" aria-label="Position image with the arrow keys"></canvas></div>
  </div>
  <div class="icon-crop-controls">
    <div class="dim">Drag or use the arrow keys to position the image.</div>
    <div class="icon-crop-zoom"><span aria-hidden="true">−</span>
      <input type="range" min="1" max="4" value="1" step="0.05" aria-label="Zoom image">
      <span aria-hidden="true">+</span>
    </div>
  </div>`;

/** A cancelled picker, superseded file or closed sheet releases its pixels
 * even if decoding finishes after the next choice. */
export function mountIconUpload(host, { changed, loading, failed }) {
  host.innerHTML = `<input type="file" hidden accept="image/png,image/jpeg,image/webp">
    <div class="icon-crop"></div>
    <div class="icon-upload-file">
      <button type="button" class="btn">Choose image</button>
      <div class="dim">${LIMITS}</div>
    </div>`;
  const file = host.querySelector("input");
  const button = host.querySelector("button");
  const crop = host.querySelector(".icon-crop");
  const controls = host.querySelector(".icon-upload-file");
  let generation = 0;
  let bitmap;
  const dispose = () => {
    generation++;
    bitmap?.close();
    bitmap = null;
  };
  button.onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files[0];
    if (!selected) return;
    file.value = "";
    dispose();
    const current = generation;
    host.append(controls);
    crop.replaceChildren();
    button.textContent = "Choose image";
    loading();
    try {
      const result = await readIconBitmap(selected);
      if (generation !== current) return result.close();
      bitmap = result;
      crop.innerHTML = cropHtml;
      crop.querySelector(".icon-crop-controls").append(controls);
      button.textContent = "Choose another image";
      mountCrop(crop, bitmap, changed);
    } catch (error) {
      if (generation === current) failed(error);
    }
  };
  return { dispose, open: () => button.click() };
}
