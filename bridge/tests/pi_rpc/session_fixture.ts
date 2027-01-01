// Test-only startup confirmation and a native follow-up that Stop must clear.
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export default function (pi) {
  const mark = (name, value) => {
    const path = join(process.env.HOME, name);
    const pending = `${path}.${process.pid}.tmp`;
    writeFileSync(pending, value);
    renameSync(pending, path);
  };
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

  pi.on("session_before_compact", async ({ customInstructions, preparation, signal }) => {
    if (customInstructions === "fixture compaction focus") {
      await delay(12_000, undefined, { signal });
      return {
        compaction: {
          summary: "Pi fixture durable compaction summary",
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
        },
      };
    }
    if (customInstructions === "fixture compaction to stop") {
      const trace = join(process.env.HOME, "compaction-stop");
      appendFileSync(trace, "started\n");
      try {
        await delay(30_000, undefined, { signal });
      } catch (error) {
        if (error?.name !== "AbortError") throw error;
        appendFileSync(trace, "aborted\n");
        return { cancel: true };
      }
      throw new Error("Fixture compaction was never aborted");
    }
  });

  if (!process.env.BUILD_PI_RPC_PROXY) return;
  mark("rpc-executable", process.execPath);
  let clearRequested = false;
  const observeCommand = records((command) => {
    if (command.type === "prompt" && command.message?.trim() === "/mcp") {
      mark("native-mcp-command", "called");
    }
    if (command.type === "clear_queue") {
      clearRequested = true;
    }
    if (command.type === "abort") {
      mark("stop-command-order", clearRequested ? "clear then abort" : "abort first");
    }
  });

  const input = process.stdin;
  const emit = input.emit;
  input.emit = function (event, ...args) {
    if (event === "data") observeCommand(args[0]);
    return emit.call(this, event, ...args);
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
