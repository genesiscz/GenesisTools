#!/usr/bin/env bun
/**
 * Writes src/utils/recording-editor/__fixtures__/text-look-fields.json: every value of a text look with its limits.
 * text-look.test.ts works the list out again, and LookPageTests.swift asks that the Look page has a control for each one.
 *
 * Run: bun scripts/recorder/write-look-fields.ts
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { watchToolRun } from "@genesiscz/utils/cli/failures/watch";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { textLookFields } from "@genesiscz/utils/recording-editor/text-look-fields";

watchToolRun({ tool: "recorder-write-look-fields" });

const path = join(import.meta.dir, "..", "..", "src/utils/recording-editor/__fixtures__/text-look-fields.json");
writeFileSync(path, `${SafeJSON.stringify(textLookFields(), null, 4)}\n`);
out.println(`wrote ${path}`);
