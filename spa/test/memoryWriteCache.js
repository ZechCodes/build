// The durable write cache, held in memory.
import { vi } from 'vitest';

export function memoryWriteCache() {
  const rows = new Map();
  return {
    rows, activateProjection() {}, deactivateProjection() {}, subscribe: () => () => {},
    list: async () => [...rows.values()], get: async id => rows.get(id),
    put: vi.fn(async row => { rows.set(row.operationId, structuredClone(row)); return row; }),
    putMany: vi.fn(async batch => { for (const row of batch) rows.set(row.operationId, structuredClone(row)); }),
    update: async (id, update, options={}) => { if(options.accept && !options.accept()) return rows.get(id); const row = update(rows.get(id)); if (row) rows.set(id, row); return rows.get(id); },
    accept: async (id, fields) => { const row = rows.get(id); Object.assign(row, fields, {acknowledged:true,state:'accepted'}); return row; },
    confirm: async (id, fields) => { const row = rows.get(id); Object.assign(row, fields, {acknowledged:true,state:fields.confirmation.state}); return row; },
    reevaluateRefresh: async ({operationId}) => { const row=rows.get(operationId); if(row) row.refreshPending=true; },
    acquireLease: async () => true, renewLease: async () => true, releaseLease: async () => true,
  };
}
