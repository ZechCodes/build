/** Safari gives a pressed button no focus. Its nearest focusable ancestor gets
 *  it, or nothing does. This is the press's default action, so it comes last. */
export const useWebKitButtonFocus = (page) => page.evaluate(() => window.addEventListener("mousedown", (event) => {
  const button = event.target.closest("button");
  if (!button || event.defaultPrevented) return;
  event.preventDefault();
  const ancestor = button.parentElement.closest("[tabindex]");
  if (ancestor) ancestor.focus({ preventScroll: true });
  else document.activeElement.blur();
}));
