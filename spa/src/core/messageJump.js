// Going to the thread message an alert was raised with (#538).
//
// It shares the markers' jump (core/userMarkJump.js), so a marker and an alert
// never read history at once and the last press wins. Unlike a marker, an
// alert can be ahead of its chat: a link opens the chat with nothing drawn
// yet, and an alert can arrive before the message does. So this first waits
// for the chat to reach down to the message.

const WAIT_MS = 15_000;
const LOOK_AGAIN_MS = 100;

async function comesTrue(check) {
  for (const until = Date.now() + WAIT_MS; !check();) {
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
  }
  return true;
}

/**
 * - `load(reached)`, `jump`: as in core/userMarkJump.js.
 * - `land(sequence)`: goes to a drawn message. False when there is none.
 * - `holds(sequence)`: whether the chat is drawn and has heard of everything
 *   up to there.
 * - `visit()`: answers a check for whether the reader is still in this chat.
 */
export function createMessageJump({ jump, load, land, holds, visit }) {
  return async ({ sequence }) => {
    if (land(sequence)) return jump.cancel();
    const here = visit();
    await jump.to(sequence, {
      land,
      again: "Press Go to message to try again.",
      async load(reached, wanted) {
        const left = () => !here() || !wanted();
        const ready = await comesTrue(() => left() || holds(sequence));
        if (left()) return "left";
        return ready ? load(reached) : "failed";
      },
    });
  };
}
