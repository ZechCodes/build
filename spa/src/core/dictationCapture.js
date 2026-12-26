// Tap the recorder's stream. MediaRecorder keeps the complete recording
// independently, including when Web Audio is interrupted on a phone.
const WORKLET = new URL("./voiceAgent/worklet.js?no-inline", import.meta.url).href;
const MAX_STALL_MS = 1500;

export function dictationCapture(send, fail, Context = globalThis.AudioContext) {
  if (!Context || !globalThis.AudioWorkletNode) return null;
  const context = new Context();
  let source, node, watchdog;
  let closed = false;
  const flushed = Promise.withResolvers();
  const interrupted = () => { if (context.state !== "running") fail(); };

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(watchdog);
    flushed.resolve();
    context.removeEventListener("statechange", interrupted);
    source?.disconnect();
    if (node) {
      node.port.onmessage = null;
      node.port.postMessage("end");
      node.port.close();
      node.disconnect();
    }
    // Give the processor a render quantum to exit before closing in Chromium.
    setTimeout(() => void context.close().catch(() => {}), node ? 100 : 0);
  }

  function expectAudio() {
    clearTimeout(watchdog);
    watchdog = setTimeout(fail, MAX_STALL_MS);
  }

  // Resume during the tap, before the browser asks for permission (Safari).
  let ready;
  try {
    if (!context.audioWorklet) {
      close();
      return null;
    }
    ready = Promise.all([context.resume(), context.audioWorklet.addModule(WORKLET)]).catch(fail);
  } catch {
    close();
    return null;
  }

  async function connect(stream) {
    const began = performance.now();
    await ready;
    if (closed) return;
    // A slow worklet load could have left out the beginning of the recording.
    if (performance.now() - began > 150 || context.state !== "running") return fail();
    context.addEventListener("statechange", interrupted);
    node = new AudioWorkletNode(context, "build-dictation", { channelCount: 1, channelCountMode: "explicit" });
    node.addEventListener("processorerror", fail, { once: true });
    node.port.onmessage = ({ data }) => {
      if (!data) return flushed.resolve();
      expectAudio();
      send(data.buffer, data.level);
    };
    source = context.createMediaStreamSource(stream);
    source.connect(node);
    node.connect(context.destination); // The worklet's output stays silent.
    expectAudio();
  }

  return {
    start(stream) { void connect(stream).catch(fail); },
    finish() {
      if (!node) return fail();
      node.port.postMessage("finish");
      return flushed.promise;
    },
    close,
  };
}
