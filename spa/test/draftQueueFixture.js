import { submitWrite } from "../src/core/bridgeApi/v1/writeMethods.js";
import { createWriteOperationService } from "../src/core/writeOperations.js";

export function draftWriteQueue({ deviceId, methods, onWrite }) {
  let journal = "draft-journal";
  let opening;
  const raws = [];
  const service = createWriteOperationService({
    accountId: "draft-test-account", principalId: "draft-test-principal", deviceId,
  });
  const bind = (name = journal) => {
    journal = name;
    const epoch = `epoch:${name}`;
    const session = {
      onWriteFrame(callback) { opening = callback; return () => {}; },
      async callRaw(method, params, options) {
        if (method.startsWith("writes.")) return { journal_incarnation: name, operations: [], cursor: "draft-cursor" };
        const id = options.write.operation_id;
        raws.push({ method, params, id });
        const result = await onWrite?.(params, id);
        return { ok: true, bridge_epoch: epoch, write: {
          operation_id: id, phase: "ack", state: "accepted", revision: 1, accepted_epoch: epoch,
        }, result: result || {} };
      },
    };
    return service.bind({
      session, greeting: { bridge_epoch: epoch, journal_incarnation: name, capabilities: ["bridge.epoch"], ack_confirm_methods: methods },
    });
  };
  return {
    service, bind, raws,
    submit: (method, params, options) => submitWrite(service, method, params, options),
    confirm(id, outcome) {
      return opening({
        type: "writes.confirmed", bridge_epoch: `epoch:${journal}`, operation_id: id, revision: 2, ...outcome,
      });
    },
  };
}
