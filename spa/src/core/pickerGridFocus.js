// Arrow keys over picker rows. A row is one visual line: a project link with
// its expand control, or a single destination. Up and Down move one row and
// keep the column where that row has it, remembering the wanted column across
// single-target rows. Left and Right move within the row. Moving focus never
// activates, expands or collapses anything.

const ROW_STEPS = { ArrowDown: 1, ArrowUp: -1 };
const COLUMN_STEPS = { ArrowRight: 1, ArrowLeft: -1 };

/** Group focusable cells, in document order, by the row element `rowOf` names. */
export function pickerGridRows(cells, rowOf) {
  const rows = [];
  let lastRow = null;
  for (const cell of cells) {
    const row = rowOf(cell);
    if (row !== lastRow) rows.push([]);
    rows.at(-1).push(cell);
    lastRow = row;
  }
  return rows;
}

function cellPosition(rows, cell) {
  for (const [row, cells] of rows.entries()) {
    const column = cells.indexOf(cell);
    if (column >= 0) return { row, column };
  }
  return null;
}

function verticalMove(rows, position, step, wantedColumn) {
  if (!position) {
    const row = step > 0 ? 0 : rows.length - 1;
    return { target: rows[row][0], column: 0 };
  }
  const cells = rows[(position.row + step + rows.length) % rows.length];
  return { target: cells[Math.min(wantedColumn, cells.length - 1)], column: wantedColumn };
}

function horizontalMove(rows, position, step) {
  if (!position) return null;
  const target = rows[position.row][position.column + step];
  return target ? { target, column: position.column + step } : null;
}

/** Where `key` moves focus from `active`, or null when the key is not ours.
 *  `remembered` is the previous result, so the wanted column survives rows
 *  that lack it. Focus outside the rows (the search field) enters vertically
 *  at the first column and keeps Left and Right for text editing. */
export function pickerArrowTarget(rows, active, key, remembered = null) {
  if (!rows.length) return null;
  const position = cellPosition(rows, active);
  if (ROW_STEPS[key]) {
    const wanted = remembered?.target === active ? remembered.column : position?.column ?? 0;
    return verticalMove(rows, position, ROW_STEPS[key], wanted);
  }
  if (COLUMN_STEPS[key]) return horizontalMove(rows, position, COLUMN_STEPS[key]);
  return null;
}
