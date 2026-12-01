import { afterAll } from "vitest";
import { retainLayoutBrowserForFile } from "../browser/layoutHarness.mjs";

afterAll(retainLayoutBrowserForFile());
