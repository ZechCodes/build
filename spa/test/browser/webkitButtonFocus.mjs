// On macOS WebKit a button press can focus its nearest focusable ancestor
// before click. Reproduce that default action in Chromium on real taps.
export async function useWebKitButtonFocus(page) {
  await page.evaluate(() => {
    document.addEventListener("mousedown", (event) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const ancestor = event.target.closest("button")?.parentElement.closest("[tabindex]");
      if (!ancestor) return;
      event.preventDefault();
      ancestor.focus({ preventScroll: true });
    });
  });
}
