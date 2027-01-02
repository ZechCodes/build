// The current page's connect-src excludes new registrations. An anonymous
// image can check reachability without authorizing discovery, sending Build
// credentials or widening that policy. Only try the signed draft's origin.
export function browserCheck(origin, probe, signal) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin || url.origin === globalThis.location?.origin
      || typeof probe !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(probe)) {
    return false;
  }
  const timeout = AbortSignal.timeout(5000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return new Promise(resolve => {
    const image = new Image();
    const finish = (ok) => {
      stop.removeEventListener("abort", cancel);
      image.onload = image.onerror = null;
      resolve(ok);
    };
    const cancel = () => {
      finish(false);
      image.src = "";
    };
    stop.throwIfAborted();
    stop.addEventListener("abort", cancel, { once: true });
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = origin + "/.well-known/build-bridge/check/" + probe;
  });
}
