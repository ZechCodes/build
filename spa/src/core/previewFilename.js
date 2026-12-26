// Fit the stem and extension as one line so the ellipsis touches the extension.
function fitFilename(name, measure, width) {
  if (measure(name) <= width) return name;
  const dot = name.lastIndexOf(".");
  const split = dot > 0 ? dot : name.length;
  const stem = name.slice(0, split);
  const extension = name.slice(split);
  const ending = `…${extension}`;
  if (measure(ending) > width) return name;

  const segments = typeof Intl.Segmenter === "function"
    ? Array.from(new Intl.Segmenter().segment(stem), ({ segment }) => segment)
    : Array.from(stem);
  const shortened = (count) => segments.slice(0, count).join("").trimEnd() + ending;
  let lower = 0;
  let upper = segments.length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (measure(shortened(middle)) <= width) lower = middle;
    else upper = middle - 1;
  }
  return shortened(lower);
}

/** The dialog announces the full name. This label also keeps it as its tooltip. */
export function wirePreviewFilename(label) {
  const doc = label.ownerDocument;
  let context;
  const fit = () => {
    const width = label.clientWidth;
    if (!width || label.hidden) return;
    context ??= doc.createElement("canvas").getContext("2d");
    if (!context) return;
    context.font = doc.defaultView.getComputedStyle(label).font;
    const name = label.title.replace(/[\t\r\n]/g, " ");
    label.textContent = fitFilename(name, (text) => context.measureText(text).width, width);
  };
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(fit) : null;
  observer?.observe(label);
  void doc.fonts?.ready.then(fit);

  return {
    show(name) {
      label.title = name;
      label.textContent = name;
      label.hidden = false;
      fit();
    },
    hide() { label.hidden = true; },
    dispose() { observer?.disconnect(); },
  };
}
