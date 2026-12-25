// The pages of a PDF as a column that scrolls (#583). Every page has its place
// from the start; only those near the view hold a canvas, which goes again when
// they leave, so a long PDF costs no more memory than a short one.

/** The most pixels one page is drawn with. Closer in than this it is softer,
 *  and not a page that ends the tab. */
const PAGE_MAX_PIXELS = 2 ** 23;
const SIDE_MAX_PIXELS = 8192;

/** How far past the view pages are drawn, as a share of its height. */
const AHEAD = "75%";

/** How long the width has to hold still before pages are drawn again for it. */
const SETTLED_MS = 150;

const UNDRAWN = "This page can’t be shown";

/** The page at this height on the screen, or the nearest one to it. */
export function pageAt(column, clientY) {
  const pages = column.children;
  let low = 0;
  let high = pages.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (pages[middle].getBoundingClientRect().bottom < clientY) low = middle + 1;
    else high = middle;
  }
  return pages[low];
}

/** How much larger than its own size to draw a page for it to be sharp at
 *  `width`, within what one canvas may hold. */
function drawingScale({ width, height }, wanted) {
  return Math.min(wanted / width, SIDE_MAX_PIXELS / Math.max(width, height), Math.sqrt(PAGE_MAX_PIXELS / (width * height)));
}

class Page {
  #pdf;
  #number;
  #rendering = null;
  #broken = false;
  #drawnFor = 0;

  constructor(doc, pdf, number, size) {
    this.#pdf = pdf;
    this.#number = number;
    this.near = false;
    this.element = doc.createElement("div");
    this.element.className = "pdf-page";
    this.element.setAttribute("role", "img");
    this.element.setAttribute("aria-label", `Page ${number}`);
    this.#shape(size);
  }

  #shape({ width, height }) {
    this.element.style.aspectRatio = `${width} / ${height}`;
  }

  wantsDrawing(width) {
    return this.near && !this.#broken && this.#drawnFor !== width;
  }

  /** Draw for a column `width` across. `resized(before)` hears that the page
   *  turned out another height than the `before` it stood in for. */
  async draw(width, resized) {
    let canvas;
    try {
      const proxy = await this.#pdf.getPage(this.#number);
      if (!this.near) return;
      const size = proxy.getViewport({ scale: 1 });
      const before = this.element.getBoundingClientRect();
      this.#shape(size);
      resized(before, this.element.getBoundingClientRect());

      const viewport = proxy.getViewport({
        scale: drawingScale(size, width * (this.element.ownerDocument.defaultView.devicePixelRatio || 1)),
      });
      canvas = this.element.ownerDocument.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      this.#rendering = proxy.render({ canvas, viewport });
      await this.#rendering.promise;
      if (!this.near) return;
      this.#show(canvas);
      canvas = null;
      this.#drawnFor = width;
      proxy.cleanup();
    } catch (error) {
      // One that left the view was told to stop, and may be back in it by now.
      if (this.near && error?.name !== "RenderingCancelledException") this.#break();
    } finally {
      this.#rendering = null;
      release(canvas);
    }
  }

  #show(content) {
    release(this.element.querySelector("canvas"));
    this.element.replaceChildren(content);
  }

  #break() {
    this.#broken = true;
    this.#show(UNDRAWN);
    this.element.setAttribute("aria-label", `Page ${this.#number}. ${UNDRAWN}`);
  }

  /** Give back what the page holds, now that it is out of sight. */
  leave() {
    this.near = false;
    this.#rendering?.cancel();
    if (this.#broken) return;
    this.#drawnFor = 0;
    this.#show("");
  }
}

/** Safari keeps a canvas's memory until its size is taken away. */
function release(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Fill `column`, inside `scroller`, with the first `count` pages of `pdf`,
 * each taken to be `size` until it is read. `onPage(number)` hears which page
 * is in the middle of the view. Answers a function that lets go of them.
 */
export function pdfPages({ scroller, column, pdf, count, size, onPage }) {
  const doc = scroller.ownerDocument;
  const view = doc.defaultView;
  const pages = new Map();
  for (let number = 1; number <= count; number += 1) {
    const page = new Page(doc, pdf, number, size);
    pages.set(page.element, page);
  }
  column.replaceChildren(...pages.keys());

  let width = 0;
  let drawing = false;

  const middle = () => {
    const { top, height } = scroller.getBoundingClientRect();
    return top + height / 2;
  };
  const distance = ({ element }) => {
    const { top, bottom } = element.getBoundingClientRect();
    return Math.max(top - middle(), middle() - bottom, 0);
  };
  const nextToDraw = () => [...pages.values()]
    .filter((page) => page.wantsDrawing(width))
    .sort((one, other) => distance(one) - distance(other))[0];

  // A page above the view that turns out taller must not push the reader down.
  const keepPlace = (before, after) => {
    if (before.top < scroller.getBoundingClientRect().top) scroller.scrollTop += after.height - before.height;
  };

  /** One page at a time, the nearest first, until all that are near are drawn. */
  const draw = async () => {
    if (drawing || !width) return;
    drawing = true;
    for (let page = nextToDraw(); page; page = nextToDraw()) await page.draw(width, keepPlace);
    drawing = false;
  };

  const nearness = new view.IntersectionObserver((entries) => {
    entries.forEach(({ target, isIntersecting }) => {
      const page = pages.get(target);
      if (isIntersecting) page.near = true;
      else if (page.near) page.leave();
    });
    void draw();
  }, { root: scroller, rootMargin: `${AHEAD} 0px` });
  pages.forEach((page) => nearness.observe(page.element));

  let settling;
  const drawForWidth = () => {
    width = column.clientWidth;
    void draw();
  };
  const widths = new view.ResizeObserver(() => {
    clearTimeout(settling);
    if (width) settling = setTimeout(drawForWidth, SETTLED_MS);
    else drawForWidth();
  });
  widths.observe(column);

  let telling = false;
  const tellPage = () => {
    telling = false;
    onPage([...column.children].indexOf(pageAt(column, middle())) + 1);
  };
  const onScroll = () => {
    if (telling) return;
    telling = true;
    view.requestAnimationFrame(tellPage);
  };
  scroller.addEventListener("scroll", onScroll, { passive: true });

  return () => {
    scroller.removeEventListener("scroll", onScroll);
    nearness.disconnect();
    widths.disconnect();
    clearTimeout(settling);
    pages.forEach((page) => page.leave());
  };
}
