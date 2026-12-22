// A file's tile shows only its picture or icon. Its name is on the tile's
// label, and what can be done with it is in the popover it opens.

export const tileName = (tile) => tile?.dataset.composerTip;

export const tileNames = (root) =>
  [...root.querySelectorAll(".composer-chip[data-index]")].map(tileName);

const openedPopover = (tile) => {
  tile.click();
  return document.querySelector(".composer-file-popover");
};

/** What the tile's popover says about its upload. Closes it again. */
export function tileNote(tile) {
  const note = openedPopover(tile).querySelector(".composer-file-note").textContent;
  tile.click();
  return note;
}

export const removeTile = (tile) =>
  openedPopover(tile).querySelector('[data-file-action="remove"]').click();
