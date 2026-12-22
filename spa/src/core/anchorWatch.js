// Whether the button a menu hangs from has moved. A scroll event says only
// that something scrolled: the list may have come to rest before the menu
// opened, or the messages may have settled under a header that stayed put.
// Only a button that moved or went leaves its menu out of place.

const cornerOf = (element) => {
  const { left, top } = element.getBoundingClientRect();
  return { left, top };
};

/** `moved()` answers whether `element` has moved, or gone, since it last
 *  answered; the first answer is measured from this call. */
export function watchAnchor(element) {
  let stood = cornerOf(element);
  return {
    moved() {
      const before = stood;
      stood = cornerOf(element);
      return !element.isConnected || stood.left !== before.left || stood.top !== before.top;
    },
  };
}
