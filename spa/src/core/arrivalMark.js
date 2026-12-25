// The brief mark on the row a press led to, so the reader sees where they
// arrived. A keyed painter owns the class attributes and may drop it, so the
// surface asks to `keep` it after a paint.

const MARKED_MS = 1800;

export function createArrivalMark(className) {
  let marked = null;
  let timer = null;

  function clear() {
    clearTimeout(timer);
    marked?.classList.remove(className);
    marked = null;
  }

  return {
    show(row) {
      clear();
      // A row marked by its route keeps that mark, which outlives this one.
      if (!row.classList.contains(className)) marked = row;
      row.classList.add(className);
      timer = setTimeout(clear, MARKED_MS);
    },
    keep(within) {
      if (marked && within.contains(marked)) marked.classList.add(className);
    },
    clear,
  };
}
