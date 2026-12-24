// The colours and type a page is told of: a fixed set of names over the app's
// own tokens, so the app can rename its tokens without breaking a page.

const TOKENS = {
  bg: "--bg", surface: "--panel2", text: "--ink", muted: "--dim", border: "--line",
  accent: "--accent", font: "--sans", mono: "--mono",
};
/** What reads on a filled accent, which no app token says for both themes. */
const ON_ACCENT = { light: "#ffffff", dark: "#131313" };

export function pageTheme(doc = document) {
  const mode = doc.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const styles = doc.defaultView.getComputedStyle(doc.documentElement);
  const tokens = Object.fromEntries(Object.entries(TOKENS)
    .map(([name, token]) => [name, styles.getPropertyValue(token).trim()]));
  return { mode, tokens: { ...tokens, "on-accent": ON_ACCENT[mode] } };
}

/** Call `changed(theme)` whenever the app's appearance changes. */
export function followPageTheme(changed, doc = document) {
  const observer = new doc.defaultView.MutationObserver(() => changed(pageTheme(doc)));
  observer.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}
