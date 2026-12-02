import { afterAll } from "vitest";
import { retainLayoutFixturesForFile } from "../browser/layoutHarness.mjs";

afterAll(retainLayoutFixturesForFile());
