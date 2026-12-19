import { expect } from "vitest";

export async function expectCenteredHeaderIcon(button) {
  const geometry = await button.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    const svg = node.querySelector("svg");
    const svgBounds = svg.getBoundingClientRect();
    const artwork = svg.getBBox();
    const center = new DOMPoint(artwork.x + artwork.width / 2, artwork.y + artwork.height / 2)
      .matrixTransform(svg.getScreenCTM());
    return {
      dx: center.x - bounds.left - bounds.width / 2,
      dy: center.y - bounds.top - bounds.height / 2,
      svgDx: svgBounds.left + svgBounds.width / 2 - bounds.left - bounds.width / 2,
      svgDy: svgBounds.top + svgBounds.height / 2 - bounds.top - bounds.height / 2,
      width: bounds.width,
      height: bounds.height,
    };
  });
  expect.soft(Math.abs(geometry.dx)).toBeLessThan(0.5);
  expect.soft(Math.abs(geometry.dy)).toBeLessThan(0.5);
  expect.soft(Math.abs(geometry.svgDx)).toBeLessThan(0.5);
  expect.soft(Math.abs(geometry.svgDy)).toBeLessThan(0.5);
  expect.soft(geometry.width).toBeGreaterThanOrEqual(28);
  expect.soft(geometry.height).toBeGreaterThanOrEqual(28);
}
