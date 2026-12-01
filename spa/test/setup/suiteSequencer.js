import { BaseSequencer } from "vitest/node";

export class SuiteSequencer extends BaseSequencer {
  async sort(specifications) {
    // Preserve Vitest's priority within each project, while spreading each
    // project's files over the shared queue. Ordering by project name would
    // otherwise give Chromium every slot before a unit file could start.
    const ordered = await super.sort(specifications);
    const projects = Map.groupBy(ordered, (spec) => spec.project.name);
    const scheduled = Array.from(projects.values()).flatMap((specs) =>
      specs.map((spec, index) => ({ spec, position: index / specs.length })));
    scheduled.sort((a, b) => a.position - b.position);
    return scheduled.map(({ spec }) => spec);
  }
}
