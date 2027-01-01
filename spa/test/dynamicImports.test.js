import { Linter } from "eslint";
import { expect, it } from "vitest";
import { srcJsFiles, srcSourceOf } from "./treeFiles.js";

// Parse expressions so whitespace, comments and multiline calls cannot hide
// an import. The one computed import is the retry inside the loader itself.
const chunkRule = {
  create(context) {
    const imported = context.sourceCode.ast.body.some(node => node.type === "ImportDeclaration"
      && node.source.value.endsWith("/loadChunk.js")
      && node.specifiers.some(spec => spec.imported?.name === "defineChunk" && spec.local.name === "defineChunk"));
    return {
      ImportExpression(node) {
        const arrow = node.parent;
        const wrapper = arrow.parent;
        if (context.filename === "core/loadChunk.js" && wrapper.id?.name === "importFrom" && node.source.name === "address") return;
        if (imported && arrow.type === "ArrowFunctionExpression" && wrapper.callee?.name === "defineChunk"
          && wrapper.arguments[1] === arrow && node.source.type === "Literal") return;
        context.report({ node, message: "Use defineChunk for dynamic imports." });
      },
    };
  },
};

const linter = new Linter();
const check = (file, code) => linter.verify(code, {
  plugins: { build: { rules: { chunk: chunkRule } } }, rules: { "build/chunk": "error" },
}, { filename: file });

it("rejects bare and computed imports even inside the loader", () => {
  expect(check("core/loadChunk.js", 'const open = () => import /* lazy */ ("./editor.js");')).toHaveLength(1);
  expect(check("views/next.js", "const next = url => import(url);")).toHaveLength(1);
});

it("puts every dynamic import behind the shared chunk loader", () => {
  const errors = [];
  for (const file of srcJsFiles()) {
    const code = srcSourceOf(file);
    if (!/\bimport\s*(?:\/|\()/.test(code)) continue;
    errors.push(...check(file, code).map(m => `${file}:${m.line} ${m.message}`));
  }
  expect(errors).toEqual([]);
});
