#!/usr/bin/env bun
/**
 * Writes src/utils/recording-editor/__fixtures__/text-layout.json: every look of the library, and how text-layout.ts
 * sets some texts with it. text-look.test.ts works every case out again, and RecorderTextLookTests.swift holds the
 * renderer's layout to the same file.
 *
 * Run: bun scripts/recorder/write-text-layout-cases.ts
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { watchToolRun } from "@genesiscz/utils/cli/failures/watch";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { textLayoutCases } from "@genesiscz/utils/recording-editor/text-layout-cases";

watchToolRun({ tool: "recorder-write-text-layout-cases" });

const path = join(import.meta.dir, "..", "..", "src", "utils", "recording-editor", "__fixtures__", "text-layout.json");
writeFileSync(path, `${SafeJSON.stringify(textLayoutCases(), null, 4)}\n`);
out.println(`wrote ${path}`);
