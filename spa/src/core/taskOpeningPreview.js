// A cached task identity can label an opening before its detail is available.
// Pass only display fields to the view. The preview is never a task record.
import { readCachedMany, subscribeCache } from "./localCache.js";
import { summaryAddress } from "./taskSummaryCache.js";
import { tasksAddress } from "./trackerCache.js";

function openingPreview(summary, list, { projectId, taskId }) {
  const matches = (row) => row?.id === taskId && (!row.project_id || row.project_id === projectId);
  const board = list?.tasks?.find(matches);
  const normalized = summary?.task;
  const task = matches(normalized) && (normalized.updated_at || "") >= (board?.updated_at || "")
    ? normalized : board;
  if (!task) return null;
  const { title, number, status, state } = task;
  return { title, number, status, state };
}

export function watchTaskOpeningPreview({ deviceId, projectId, taskId }, { needed, paint, listChanged }) {
  const addresses = [summaryAddress({ deviceId, projectId }, taskId), tasksAddress(deviceId, projectId)];
  let serial = 0;
  let disposed = false;

  async function read() {
    if (disposed || !needed()) return;
    const request = ++serial;
    const [summary, list] = await readCachedMany(addresses);
    if (disposed || request !== serial || !needed()) return;
    paint(openingPreview(summary?.value, list?.value, { projectId, taskId }));
  }

  const stops = [
    subscribeCache(addresses[0], () => void read()),
    subscribeCache(addresses[1], () => {
      listChanged();
      void read();
    }),
  ];
  void read();
  return () => {
    disposed = true;
    stops.forEach((stop) => stop());
  };
}
