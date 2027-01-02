// Navigation support and environment rows are read from the cache, never hello
// or connection state. Canonical writers and sync remain their existing owners.
import { visibleEnvironments } from "./spaceEnvironments.js";
import { subscribeSpaceView } from "./spaceView.js";
import { readEnvironmentSupport, environmentWizardSupported } from "./environmentSupport.js";
import { readCachedEnvironments } from "./environmentCache.js";
import { DEVICES_ADDRESS, subscribeCache } from "./localCache.js";

export async function readEnvironmentNavigation(devices) {
  const rows = await Promise.all(devices.map(async (device) => {
    const [support, environments] = await Promise.all([readEnvironmentSupport(device.id), readCachedEnvironments(device.id)]);
    return { deviceId: device.id, supported: support.list, wizardSupported: environmentWizardSupported(support), createSupported: support.create,
      environments: visibleEnvironments(environments, null, device.id).map((row) => ({ ...row, deviceId: device.id })) };
  }));
  return { devices, creationSupport: Object.fromEntries(rows.map(row=>[row.deviceId,row.wizardSupported])), createSupport: Object.fromEntries(rows.map(row=>[row.deviceId,row.createSupported])), environments: rows.flatMap((row) => row.environments), support: Object.fromEntries(rows.map((row) => [row.deviceId, row.supported])) };
}

export function followEnvironmentNavigation(devices, onChange, {
  subscribeDevices = (listener) => subscribeCache(DEVICES_ADDRESS, listener),
} = {}) {
  let disposed = false;
  let reading = 0;
  const read = async () => {
    const token = ++reading;
    const context = await readEnvironmentNavigation(devices());
    if (!disposed && token === reading) onChange(context);
  };
  const stop = subscribeCache({}, (address) => {
    if (["environment-support", "environments"].includes(address.kind)) void read();
  });
  const stopSpace = subscribeSpaceView(() => void read());
  // The toolbar supplies the device store's readback event so it only reads
  // after the committed list has reached App.devices.
  const stopDevices = subscribeDevices(() => void read());
  return { ready: read(), dispose() { disposed = true; stop(); stopDevices(); stopSpace(); } };
}
