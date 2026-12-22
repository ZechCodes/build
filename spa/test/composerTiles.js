// A file's tile shows only its picture or icon, with its name on the label. A
// picture's tile opens its preview, which holds its Remove. For anything else, what
// can be done with it is in the popover its tile opens.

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

/** The trash button in the open preview, or null. */
export const previewRemove = () => document.querySelector(".thread-lightbox-remove");

export function removeTile(tile) {
  const popover = openedPopover(tile);
  (popover ? popover.querySelector('[data-file-action="remove"]') : previewRemove()).click();
}
