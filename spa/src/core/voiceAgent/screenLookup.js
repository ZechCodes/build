/** How often one answer looks at the screen. The last look counts, even when the
 * user keeps moving. */
const MOST_LOOKS = 3;
const MOVED = Object.freeze({ error: "stale" });

/** A lookup of what is on screen, as `planFor` makes it from a directory. When
 * the user goes elsewhere before the answer is given, it looks again. */
export function lookingAgain(directory, planFor) {
  async function execute(commit, fit) {
    let seen = directory;
    for (let left = MOST_LOOKS - 1; ; left -= 1) {
      const moved = () => left > 0 && seen.outdated();
      const answer = await planFor(seen).execute((give) => commit(() => moved() ? MOVED : give()), fit);
      if (answer !== MOVED) return answer;
      seen = await seen.again();
    }
  }
  return { ...planFor(directory), execute };
}
