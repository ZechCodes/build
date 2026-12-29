// Test-only startup confirmation and a native follow-up that Stop must clear.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export default function (pi) {
  const mark = (name, value) => writeFileSync(join(process.env.HOME, name), value);
  const queuedTurn = "Pi fixture queued turn to clear";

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
      pi.sendUserMessage(queuedTurn, { deliverAs: "followUp" });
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

  if (!process.env.BUILD_PI_RPC_PROXY) return;
  let clearQueueId;
  let removedFollowUps;
  const observeCommand = records((command) => {
    if (command.type === "prompt" && command.message?.trim() === "/mcp") {
      mark("native-mcp-command", "called");
    }
    if (command.type === "clear_queue") {
      clearQueueId = command.id;
      removedFollowUps = undefined;
    }
    if (command.type === "abort") {
      mark("stop-cleared-follow-up-count", String(removedFollowUps ?? "missing"));
    }
  });
  const observeResponse = records((reply) => {
    if (clearQueueId !== undefined && reply.id === clearQueueId &&
        reply.type === "response" && reply.command === "clear_queue" && reply.success === true &&
        Array.isArray(reply.data?.followUp)) {
      removedFollowUps = reply.data.followUp.filter((turn) => turn === queuedTurn).length;
    }
  });

  const input = process.stdin;
  const emit = input.emit;
  input.emit = function (event, ...args) {
    if (event === "data") observeCommand(args[0]);
    return emit.call(this, event, ...args);
  };
  const output = process.stdout;
  const write = output.write;
  output.write = function (chunk, ...args) {
    observeResponse(chunk);
    return write.call(this, chunk, ...args);
  };
}

function records(observe) {
  let remainder = Buffer.alloc(0);
  return (chunk) => {
    remainder = Buffer.concat([remainder, Buffer.from(chunk)]);
    for (let lf = remainder.indexOf(10); lf !== -1; lf = remainder.indexOf(10)) {
      const line = remainder.subarray(0, lf);
      remainder = remainder.subarray(lf + 1);
      let record;
      try {
        record = JSON.parse(line.toString("utf8"));
      } catch {
        continue;
      }
      if (record && typeof record === "object") observe(record);
    }
  };
}
