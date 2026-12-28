import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const RATE = 24_000;
const BLOCK_SAMPLES = 960;
const BLOCK_MS = 40;
const REPLY_BLOCKS = 40;
const HEARD_RMS = 500;
const channel = { format: { type: "audio/pcm", rate: RATE } };
const audio = { input: channel, output: channel };

function tone(start) {
  const pcm = Buffer.alloc(BLOCK_SAMPLES * 2);
  for (let index = 0; index < BLOCK_SAMPLES; index += 1) {
    pcm.writeInt16LE(Math.round(6000 * Math.sin((start + index) * 440 * 2 * Math.PI / RATE)), index * 2);
  }
  return pcm.toString("base64");
}

function loudness(pcm) {
  let sum = 0;
  for (let at = 0; at < pcm.length; at += 2) sum += pcm.readInt16LE(at) ** 2;
  return Math.sqrt(sum / (pcm.length / 2));
}

/** One provider connection: it answers speech with a tone, then interrupts
 *  itself so the bridge reports how much of the tone the page played. It
 *  speaks an update the same way. From then on every reply also tries to
 *  create a task without saying which, so no task can come of it. */
function converse(socket) {
  const session = { open: true, pcm: [], heardBlocks: 0, playedMs: [], replying: false, updates: [], toolOutputs: [] };
  const send = (type, fields) => socket.send(JSON.stringify({ type, ...fields }));
  let turn = 0;
  let reply = null;
  let heardSamples = 0;

  function endReply() {
    if (!reply) return;
    clearInterval(reply.timer);
    send("response.done", { turn, response: { id: reply.stream.response_id, status: "cancelled" } });
    reply = null;
    session.replying = false;
  }

  function sendBlock() {
    if (reply.blocks === REPLY_BLOCKS) {
      clearInterval(reply.timer);
      send("edgeinstant.playback.stop_requested", { turn, response_id: reply.stream.response_id,
        emitted_samples: reply.blocks * BLOCK_SAMPLES, played_samples: 0 });
      return;
    }
    const start = reply.blocks * BLOCK_SAMPLES;
    send("response.output_audio.delta", { ...reply.stream, content_index: 0, rate: RATE,
      sample_start: start, sample_end: start + BLOCK_SAMPLES, delta: tone(start) });
    reply.blocks += 1;
  }

  function startReply() {
    turn += 1;
    const stream = { turn, response_id: `response-${turn}`, output_index: 0 };
    send("response.output_item.added", { ...stream, item: { type: "message", role: "assistant", id: `item-${turn}` } });
    reply = { stream: { ...stream, item_id: `item-${turn}` }, blocks: 0, timer: setInterval(sendBlock, BLOCK_MS) };
    session.replying = true;
    if (session.updates.length) callCreateTask({ ...stream, output_index: 1 });
  }

  function callCreateTask(stream) {
    const call = { name: "create_task", call_id: `call-${turn}` };
    send("response.output_item.added", { ...stream, item: { type: "function_call", id: `tool-${turn}`, ...call } });
    send("response.function_call_arguments.done", { ...stream, item_id: `tool-${turn}`, ...call, arguments: "{}" });
  }

  const createItem = {
    message: ({ content }) => session.updates.push(content[0].text),
    function_call_output: ({ output }) => session.toolOutputs.push(output),
  };

  const handlers = {
    "session.update": ({ session: wanted }) => send("session.updated", { session: { ...wanted, audio } }),
    "input_audio_buffer.append": (event) => {
      const pcm = Buffer.from(event.audio, "base64");
      const startMs = Math.floor(heardSamples * 1000 / RATE);
      heardSamples += pcm.length / 2;
      session.pcm.push(pcm);
      if (loudness(pcm) < HEARD_RMS) return;
      session.heardBlocks += 1;
      if (reply) return;
      send("input_audio_buffer.speech_started", { audio_start_ms: startMs });
      send("input_audio_buffer.speech_stopped");
      startReply();
    },
    "conversation.item.create": ({ item }) => createItem[item.type](item),
    "response.create": startReply,
    "conversation.item.truncate": (event) => {
      session.playedMs.push(event.audio_end_ms);
      endReply();
    },
  };
  socket.on("message", (data) => {
    const event = JSON.parse(data);
    handlers[event.type]?.(event);
  });
  socket.on("error", () => {});
  socket.on("close", () => { session.open = false; clearInterval(reply?.timer); });
  send("session.created", { session: { type: "realtime", tools: [], tool_choice: "none", audio } });
  return session;
}

/** A synthetic EdgeInstant server on loopback. `sessions` records what each
 *  bridge connection sent. */
export async function startVoiceProvider(t, port) {
  const sessions = [];
  const server = createServer((request, response) => {
    response.writeHead(request.url === "/readyz" ? 200 : 404).end();
  });
  const sockets = new WebSocketServer({ server, path: "/v1/realtime" });
  sockets.on("connection", (socket) => sessions.push(converse(socket)));
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    server.close();
  });
  return { sessions };
}
