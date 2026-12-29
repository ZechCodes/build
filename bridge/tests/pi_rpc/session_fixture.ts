// Test-only startup confirmation and a native follow-up that Stop must clear.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export default function (pi) {
  const mark = (name, value) => writeFileSync(join(process.env.HOME, name), value);

  if (process.env.BRIDGE_MCP_TOKEN) mark("ambient-authority", "leaked");
  pi.on("session_start", (_event, ctx) => {
    void ctx.ui.confirm("Fixture confirmation", "private confirmation text").then((answer) => {
      const receipt = process.env.BUILD_PI_RPC_PROXY ? "confirmation-result" : "unbound-confirmation-result";
      mark(receipt, String(answer));
    });
  });

  pi.on("before_agent_start", (event) => {
    // Catch-up packets can quote the held turn inside a later prompt.
    if (event.prompt?.split("\n", 1)[0]?.trim() === "Pi fixture held turn") {
      pi.sendUserMessage("Pi fixture queued turn to clear", { deliverAs: "followUp" });
      mark("native-follow-up-queued", "queued");
    }
  });

  pi.on("session_before_compact", ({ customInstructions, preparation }) => {
    if (customInstructions === "fixture compaction focus") {
      return {
        compaction: {
          summary: "Pi fixture durable compaction summary",
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
        },
      };
    }
  });

  const input = process.stdin;
  const emit = input.emit;
  let remainder = Buffer.alloc(0);
  let queueCleared = false;
  input.emit = function (event, ...args) {
    if (event === "data") {
      remainder = Buffer.concat([remainder, Buffer.from(args[0])]);
      for (let lf = remainder.indexOf(10); lf !== -1; lf = remainder.indexOf(10)) {
        const line = remainder.subarray(0, lf);
        remainder = remainder.subarray(lf + 1);
        observeCommand(line);
      }
    }
    return emit.call(this, event, ...args);
  };

  function observeCommand(line) {
    let command;
    try {
      command = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    if (command.type === "prompt" && command.message?.trim() === "/mcp") {
      mark("native-mcp-command", "called");
    }
    if (command.type === "clear_queue") queueCleared = true;
    if (command.type === "abort") {
      mark("stop-command-order", queueCleared ? "cleared first" : "not cleared");
    }
  }
}
