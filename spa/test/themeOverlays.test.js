// Menus and popovers float above the surface that opened them, so they sit on
// the palette's raised ground: the same white as the conversation in Light, one
// step lighter than it in Dark. Sheets and dialogs keep the conversation ground,
// whose inner panels and fields are drawn against it.

import { describe, expect, it } from "vitest";
import { contrast, spaFile, themeTokens, withoutComments } from "./themeTokens.js";

const RAISED = {
  "src/styles.css": [".connection-menu", "select::picker(select)", ".tabmenu", ".splitmenu", ".confirm-popover", ".agent-idle"],
  "src/styles/navigation-picker.css": [".tbmenu"],
  "src/styles/repoPicker.css": [".repo-picker-list"],
  "src/styles/surfaces.css": [".workspace-refmenu"],
  "src/styles/taskReview.css": [".task-review-more-body"],
  "src/styles/filterMenu.css": [".filter-menu .fmenu-pop"],
  "src/styles/inboxPanels.css": [".inbox-panel"],
};

/** The declarations of the first rule whose selector is exactly `selector`. */
function declarations(css, selector) {
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g))
    if (selectors.trim() === selector) return body;
  return null;
}

describe("floating menus and popovers", () => {
  for (const [path, selectors] of Object.entries(RAISED)) {
    const css = withoutComments(spaFile(path));
    it.each(selectors)(`${path} %s sits on the raised ground`, (selector) => {
      const body = declarations(css, selector);
      expect(body, selector).not.toBeNull();
      expect(body.match(/background:\s*([^;]+)/)?.[1].trim()).toBe("var(--raised)");
    });
  }

  it.each(["light", "dark"])("keeps text and row states readable on the raised ground in %s", (theme) => {
    const tokens = themeTokens()[theme];
    for (const ink of ["--text", "--secondary", "--dim", "--accent"])
      expect(contrast(tokens[ink], tokens["--raised"]), ink).toBeGreaterThanOrEqual(4.5);
    for (const fill of ["--hover", "--selected", "--line"]) expect(tokens[fill], fill).not.toBe(tokens["--raised"]);
  });
});
