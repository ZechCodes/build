// A recording as the WAV a machine's transcriber takes: 16 kHz, one channel,
// 16 bits. The browser that recorded it decodes it, so the machine needs no
// decoder for WebM or MP4.

export const WAV_RATE = 16000;
const HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;

/** The longest recording that is turned into text. The machine takes 5 MiB,
 *  which is a little more than this at the rate above. */
export const TRANSCRIBED_MAX_MS = 150_000;

const UNREADABLE = "This browser could not read the recording.";

function mixedToMono(decoded) {
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, index) => decoded.getChannelData(index));
  if (channels.length === 1) return channels[0];
  return channels[0].map((_, at) => channels.reduce((sum, channel) => sum + channel[at], 0) / channels.length);
}

const sample = (value) => {
  const held = Math.max(-1, Math.min(1, value));
  return Math.round(held < 0 ? held * 0x8000 : held * 0x7fff);
};

/** 16-bit mono WAV bytes of `samples`, which run from -1 to 1. */
export function wavBytes(samples, rate = WAV_RATE) {
  const dataBytes = samples.length * BYTES_PER_SAMPLE;
  const bytes = new ArrayBuffer(HEADER_BYTES + dataBytes);
  const view = new DataView(bytes);
  const word = (at, text) => [...text].forEach((letter, index) => view.setUint8(at + index, letter.charCodeAt(0)));
  word(0, "RIFF");
  view.setUint32(4, HEADER_BYTES - 8 + dataBytes, true);
  word(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * BYTES_PER_SAMPLE, true);
  view.setUint16(32, BYTES_PER_SAMPLE, true);
  view.setUint16(34, 8 * BYTES_PER_SAMPLE, true);
  word(36, "data");
  view.setUint32(40, dataBytes, true);
  samples.forEach((value, index) => view.setInt16(HEADER_BYTES + index * BYTES_PER_SAMPLE, sample(value), true));
  return bytes;
}

/** Decode a recording and answer it as a WAV blob. Decoding in a context of
 *  the wanted rate resamples to it. */
export async function recordingAsWav(file, Context = globalThis.OfflineAudioContext, skipSamples = 0) {
  let decoded;
  try {
    decoded = await new Context(1, 1, WAV_RATE).decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error(UNREADABLE);
  }
  const samples = mixedToMono(decoded).subarray(skipSamples);
  if (!samples.length && skipSamples) return null;
  return new Blob([wavBytes(samples, decoded.sampleRate)], { type: "audio/wav" });
}
