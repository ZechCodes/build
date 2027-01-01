import { Linter } from "eslint";
import { expect, it } from "vitest";
import { srcJsFiles, srcSourceOf } from "./treeFiles.js";

// Parse the expression, including multiline calls and comments between tokens.
// Only the retry inside the loader itself needs a computed URL.
it("puts every dynamic import behind the shared chunk loader", () => {
  const linter = new Linter();
  const errors = [];
  const rule = {
    create(context) {
      return {
        ImportExpression(node) {
          const wrapper = node.parent.parent;
          if (node.parent.type === "ArrowFunctionExpression" && wrapper.callee?.name === "defineChunk"
            && wrapper.arguments[1] === node.parent && node.source.type === "Literal") return;
          context.report({ node, message: "Use defineChunk for dynamic imports." });
        },
      };
    },
  };
  for (const file of srcJsFiles()) {
    const code = srcSourceOf(file);
    if (!/\bimport\s*(?:\/|\()/.test(code) || file === "core/loadChunk.js") continue;
    const messages = linter.verify(code, { plugins: { build: { rules: { chunk: rule } } }, rules: { "build/chunk": "error" } });
    errors.push(...messages.map(m => `${file}:${m.line} ${m.message}`));
  }
  expect(errors).toEqual([]);
});
