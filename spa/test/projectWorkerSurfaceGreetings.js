import recorded from "./fixtures/projectWorkerSurfacesLegacyHello.json";
import current from "../../fixtures/api/v1/session.hello.json";

// The exact session.hello fixture from dev 06b2c79581a300e8a4943c653a5556cc2df26b7e.
export const strictWorkerRosterGreeting = recorded.result;
export const detailedWorkerRosterGreeting = current.result;
