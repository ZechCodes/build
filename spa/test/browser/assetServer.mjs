// A bridge's asset GET, served beside the layout page. A test changes `file`
// to replace, refuse, withhold or be `busy` for it, and reads `requests` back.

const RANGE = /^bytes=(\d+)-(\d*)$/;

const refuse = (response, status, error_code) => {
  response.statusCode = status;
  response.end(JSON.stringify({ error: error_code, error_code, retryable: false }));
};

function send(request, response, { bytes, etag, mime, holdBody }) {
  const [, from, to] = RANGE.exec(request.headers.range || "") || [];
  const start = Number(from || 0);
  const end = to ? Math.min(Number(to) + 1, bytes.length) : bytes.length;
  response.statusCode = request.headers.range ? 206 : 200;
  response.setHeader("ETag", etag);
  response.setHeader("Content-Type", mime);
  response.setHeader("Content-Length", end - start);
  if (request.headers.range) response.setHeader("Content-Range", `bytes ${start}-${end - 1}/${bytes.length}`);
  if (!holdBody) return response.end(bytes.subarray(start, end));
  response.write(bytes.subarray(start, start + 1));
  return holdBody.then(() => { if (!response.destroyed) response.end(bytes.subarray(start + 1, end)); });
}

export function assetServer({ key = ({ path }) => path } = {}) {
  const files = new Map();
  const requests = [];
  const plugin = {
    name: "test-asset-server",
    configureServer(server) {
      server.middlewares.use("/v1/assets", async (request, response) => {
        const path = key(JSON.parse(Buffer.from(request.headers["x-build-asset"], "base64url")));
        requests.push({ path, range: request.headers.range, ifMatch: request.headers["if-match"] });
        const file = files.get(path);
        await file?.held;
        if (!file) return refuse(response, 404, "not_found");
        if (file.busy > 0) {
          file.busy -= 1;
          return refuse(response, 429, "busy");
        }
        if (file.refusal) return refuse(response, ...file.refusal);
        const wanted = request.headers["if-match"];
        if (wanted && wanted !== file.etag) return refuse(response, 412, "asset_changed");
        send(request, response, file);
      });
    },
  };
  return { files, requests, plugin };
}

/** Give the page a signed-in device whose session reads these assets, and
 *  keep each read's signal in `dispatched`, in the order they were sent. */
export const signInDevice = (page) => page.evaluate(() => {
  const { requests, contexts } = window.__layoutModules;
  const opening = new AbortController();
  window.dispatched ??= [];
  window.__signOut = () => {
    opening.abort(Object.assign(new Error("ended"), { code: "scope_ended" }));
    contexts.resetDeviceContexts();
  };
  contexts.adoptDeviceSession({
    deviceId: "asset-device", call: async (method) => { throw new Error(`unexpected ${method}`); }, close() {},
    assets: requests.createAssetStreams({
      lifetime: opening.signal, fetchAsset: (headers, signal) => {
        window.dispatched.push(signal);
        return fetch("/v1/assets", { headers, signal, cache: "no-store" });
      },
    }),
  });
});
