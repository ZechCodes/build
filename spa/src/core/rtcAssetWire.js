// Binary asset records on one authenticated WebRTC peer. They start sealed, so
// the bind that ties this channel to its session is authenticated. A bridge that
// offers it then carries every later record as it is, under DTLS alone.
export const ASSET_CHANNEL = Object.freeze(["assets", 3]);
export const ASSET_FRAME_MAX = 16 * 1024;
export const ASSET_DATA_MAX = 16_000;
export const ASSET_CLEAR_PROTOCOL = "dtls-binary-v1";
export const ASSET_CREDIT_MAX = 8;
const CONTROL_MAX = 8 * 1024;
const HEADER = 34;
const SECRETBOX_OVERHEAD = 40;
const CLEAR = Object.freeze({ overhead: 0, seal: (bytes) => bytes, open: (bytes) => bytes });
const MAGIC = 0x42415331; // BAS1
const CONTROL = 0;
const DATA = 1;
const UINT32_MAX = 0xffffffff;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const invalid = () => new Error("Invalid WebRTC asset record");

export const assetBinding = (value) => typeof value === "string" && /^[\da-f]{32}$/.test(value);
const bindingBytes = (value) => Uint8Array.from(value.match(/../g), (byte) => parseInt(byte, 16));
const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function checkedHeader(bytes, binding, direction, sequence) {
  const view = viewOf(bytes);
  if (bytes.length < HEADER || view.getUint32(0) !== MAGIC) throw invalid();
  if (!binding.every((byte, i) => byte === bytes[4 + i]) || bytes[20] !== direction) throw invalid();
  if (view.getBigUint64(22) !== sequence) throw invalid();
  return { kind: bytes[21], id: view.getUint32(30), body: bytes.subarray(HEADER) };
}

function readBody({ kind, id, body }) {
  if (kind === CONTROL && body.length <= CONTROL_MAX) return { id, control: JSON.parse(decoder.decode(body)) };
  if (kind !== DATA || !id || body.length <= 8 || body.length > 8 + ASSET_DATA_MAX) throw invalid();
  const offset = Number(viewOf(body).getBigUint64(0));
  if (!Number.isSafeInteger(offset)) throw invalid();
  return { id, offset, bytes: body.subarray(8) };
}

export function createAssetWire({ client, binding, seal, open }) {
  if (!assetBinding(binding)) throw invalid();
  const token = bindingBytes(binding);
  const outgoing = client ? 1 : 2;
  const incoming = client ? 2 : 1;
  let sent = 0n;
  let heard = 0n;
  let records = { overhead: SECRETBOX_OVERHEAD, seal, open };
  const record = (kind, id, body) => {
    if (!Number.isInteger(id) || id < 0 || id > UINT32_MAX) throw invalid();
    const bytes = new Uint8Array(HEADER + body.length);
    const view = viewOf(bytes);
    view.setUint32(0, MAGIC);
    bytes.set(token, 4);
    bytes[20] = outgoing;
    bytes[21] = kind;
    view.setBigUint64(22, ++sent);
    view.setUint32(30, id);
    bytes.set(body, HEADER);
    return records.seal(bytes);
  };
  return {
    /** Leave the payload layer behind, both ways, from the next record on. */
    goClear() { records = CLEAR; },
    control(id, control) {
      const body = encoder.encode(JSON.stringify(control));
      if (body.length > CONTROL_MAX) throw invalid();
      return record(CONTROL, id, body);
    },
    data(id, offset, chunk) {
      if (!id || !Number.isSafeInteger(offset) || offset < 0) throw invalid();
      if (!chunk.length || chunk.length > ASSET_DATA_MAX) throw invalid();
      const body = new Uint8Array(8 + chunk.length);
      viewOf(body).setBigUint64(0, BigInt(offset));
      body.set(chunk, 8);
      return record(DATA, id, body);
    },
    async receive(packet) {
      if (packet.length > ASSET_FRAME_MAX || packet.length < HEADER + records.overhead) throw invalid();
      const bytes = await records.open(packet);
      const decoded = readBody(checkedHeader(bytes, token, incoming, heard + 1n));
      heard += 1n;
      return decoded;
    },
  };
}
