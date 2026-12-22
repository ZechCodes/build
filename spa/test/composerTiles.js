// A file's tile shows only its picture or icon, with its name on the label. A
// picture has its own Remove beside it. For anything else, what can be done with
// it is in the popover its tile opens.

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

/** The Remove standing beside a picture's tile, or null. */
export const removeButton = (tile) =>
  tile.parentElement.querySelector(`:scope > [data-remove-index="${tile.dataset.index}"]`);

export const removeTile = (tile) =>
  (removeButton(tile) || openedPopover(tile).querySelector('[data-file-action="remove"]')).click();
