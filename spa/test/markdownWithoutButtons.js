import { markdownHtml } from "../src/core/markdown.js";

/** Rendered Markdown without its copy and wrap buttons, for tests of the blocks
 *  they stand on. The buttons have their own (markdownCopy.test.js). */
export const markdownWithoutButtons = (source, options) =>
  markdownHtml(source, options).replace(/<button type="button" class="copy-button .*?<\/button>/gs, "");

/** An unlabelled block of code, as that leaves it. */
export const codeBlockHtml = (code) =>
  `<div class="md-code-block"><div class="md-code-bar"><div class="md-code-label"></div></div><pre class="md-code"><code>${code}</code></pre></div>`;
