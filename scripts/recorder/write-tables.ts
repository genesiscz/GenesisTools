#!/usr/bin/env bun
/**
 * Writes `index.generated.ts` of the folders where one file is one row of a table, so a new row is one file.
 * A row file `<id>.ts` exports `ORDER` (a number, lowest first) and `ROW` (its `id` is the file name).
 *
 * Run: bun scripts/recorder/write-tables.ts          writes
 *      bun scripts/recorder/write-tables.ts --check  exits 1 when a file on disk is stale
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { watchToolRun } from "@genesiscz/utils/cli/failures/watch";

const HOME = "src/utils/recording-editor";

/** The folders that are tables, under the recording editor. A folder that does not exist yet is left alone. */
export const TABLE_FOLDERS = ["formats", "looks/notes", "transitions"] as const;

/** Tables of a tool, from the repository root. They read `row-table` from the package. */
export const TOOL_TABLES = ["src/clips/lib/compilation/fields"] as const;

export const GENERATED = "index.generated.ts";

/** Files of a table folder that are no rows. */
const NOT_ROWS = new Set([GENERATED, "index.ts", "types.ts"]);

export function rowFiles(dir: string): string[] {
    return readdirSync(dir)
        .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !NOT_ROWS.has(name))
        .map((name) => name.slice(0, -3))
        .sort();
}

/** The module that puts rows in order, as a file of the table `folder` imports it. */
const tableModule = (folder: string): string =>
    folder.startsWith("src/")
        ? "@genesiscz/utils/recording-editor/row-table"
        : posix.join(posix.relative(folder, "."), "row-table");

/** The text of the generated file of `folder`, which holds the rows `ids`. */
export function tableText(folder: string, ids: readonly string[]): string {
    const table = tableModule(folder);
    const local = (id: string) => `row_${id.replace(/[^A-Za-z0-9]/g, "_")}`;

    const names = new Map<string, string>();

    for (const id of ids) {
        const other = names.get(local(id));

        // Two rows with one import name would be a module that does not load.
        if (other !== undefined) {
            throw new Error(`${folder}: the rows "${other}" and "${id}" get the same name. Rename one of them.`);
        }

        names.set(local(id), id);
    }

    return [
        "// Written by scripts/recorder/write-tables.ts from the files of this folder. Do not edit it by hand.",
        "// biome-ignore-all format: generated, one row to a line",
        "// biome-ignore-all assist/source/organizeImports: generated, in the order of the file names",
        `import { inOrder } from "${table}";`,
        ...ids.map((id) => `import * as ${local(id)} from "./${id}";`),
        "",
        "export const ROWS = inOrder([",
        ...ids.map((id) => `    ${local(id)},`),
        "]);",
        "",
    ].join("\n");
}

/** Writes each stale file, or with `check` only names them. Returns the stale paths, from the repository root. */
export function writeTables({ root, check }: { root: string; check: boolean }): string[] {
    const stale: string[] = [];

    for (const folder of [...TABLE_FOLDERS, ...TOOL_TABLES]) {
        const home = folder.startsWith("src/") ? folder : posix.join(HOME, folder);
        const dir = join(root, home);

        if (!existsSync(dir)) {
            continue;
        }

        const ids = rowFiles(dir);

        const path = join(dir, GENERATED);

        // A table that lost its last row is written empty, or its index would go on importing the deleted files.
        if (!ids.length && !existsSync(path)) {
            continue;
        }

        const text = tableText(folder, ids);

        if (existsSync(path) && readFileSync(path, "utf8") === text) {
            continue;
        }

        stale.push(posix.join(home, GENERATED));

        if (!check) {
            writeFileSync(path, text);
        }
    }

    return stale;
}

if (import.meta.main) {
    watchToolRun({ tool: "recorder-write-tables" });

    const check = process.argv.includes("--check");
    const stale = writeTables({ root: resolve(import.meta.dir, "../.."), check });

    if (check && stale.length) {
        console.error(`Stale, run bun scripts/recorder/write-tables.ts:\n${stale.join("\n")}`);
        process.exit(1);
    }

    console.log(stale.length ? `Wrote ${stale.join(", ")}` : "Up to date");
}
