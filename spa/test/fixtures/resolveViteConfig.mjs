// Resolves spa/vite.config.js the way `vite <command>` does, on a Node that
// reports SIMULATED_NODE as its version (test/pinnedNode.test.js).
import { resolveConfig } from "vite";

const [command] = process.argv.slice(2);
Object.defineProperty(process.versions, "node", { value: process.env.SIMULATED_NODE });
await resolveConfig({ logLevel: "silent" }, command);
console.log(`resolved for ${command}`);
