import { readFileSync } from "node:fs";

const config = readFileSync(new URL("../../../skriftapp/app.yaml", import.meta.url), "utf8");
export const productionCsp = JSON.parse(config.match(/^  content_security_policy: (".*")$/m)[1]);
