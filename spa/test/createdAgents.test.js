import { beforeEach, describe, expect, it } from "vitest";
import {
  forgetCreatedAgent, rememberCreatedAgent, resetCreatedAgents, settleCreatedAgents, withCreatedAgents,
} from "../src/core/createdAgents.js";

const place = { deviceId: "dev-1", entityId: "run-1" };
const made = { id: "ag-new", conversation_id: "chat-new" };
const pin = { id: "pin", conversation_id: "chat-pin" };

describe("created agents", () => {
  beforeEach(resetCreatedAgents);

  it("adds the agent to its own owner's roster only", () => {
    rememberCreatedAgent(place, made);
    expect(withCreatedAgents(place, [pin])).toEqual([pin, made]);
    expect(withCreatedAgents({ ...place, entityId: "run-2" }, [pin])).toEqual([pin]);
    expect(withCreatedAgents({ ...place, deviceId: "dev-2" }, [pin])).toEqual([pin]);
  });

  it("gives way to the roster for good once it names the agent", () => {
    rememberCreatedAgent(place, made);
    const listed = { ...made, topic: "Fresh work" };
    expect(withCreatedAgents(place, [pin, listed])).toEqual([pin, listed]);
    settleCreatedAgents(place, [pin, listed]);
    expect(withCreatedAgents(place, [pin])).toEqual([pin]);
  });

  it("outlasts a roster that does not name the agent yet", () => {
    rememberCreatedAgent(place, made);
    settleCreatedAgents(place, [pin]);
    expect(withCreatedAgents(place, [pin])).toEqual([pin, made]);
  });

  it("is forgotten when the agent is removed", () => {
    rememberCreatedAgent(place, made);
    forgetCreatedAgent(place, made.id);
    expect(withCreatedAgents(place, [pin])).toEqual([pin]);
  });

  it("keeps nothing that names no owner or no conversation", () => {
    rememberCreatedAgent({ ...place, entityId: "" }, made);
    rememberCreatedAgent(place, { id: "ag-bare" });
    expect(withCreatedAgents(place, [])).toEqual([]);
    expect(withCreatedAgents({ ...place, entityId: "" }, [])).toEqual([]);
  });
});
