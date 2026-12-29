import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { tableText, writeTables } from "../../../scripts/recorder/write-tables";
import { inOrder } from "./row-table";

const ROOT = resolve(import.meta.dir, "../../..");

describe("tables of one file per row", () => {
    it("has every generated index up to date", () => {
        const run = Bun.spawnSync(["bun", "scripts/recorder/write-tables.ts", "--check"], {
            cwd: ROOT,
            env: process.env,
        });

        expect(run.stderr.toString()).toBe("");
        expect(run.exitCode).toBe(0);
    });

    it("empties the index of a table that lost its last row, and makes none for a folder without one", () => {
        const root = mkdtempSync(join(tmpdir(), "gt-tables-"));
        const dir = join(root, "src/utils/recording-editor/transitions");
        mkdirSync(dir, { recursive: true });
        mkdirSync(join(root, "src/utils/recording-editor/formats"));
        writeFileSync(join(dir, "index.generated.ts"), tableText("transitions", ["gone"]));
        const index = "src/utils/recording-editor/transitions/index.generated.ts";

        expect(writeTables({ root, check: true })).toEqual([index]);
        expect(writeTables({ root, check: false })).toEqual([index]);
        expect(readFileSync(join(root, index), "utf8")).toBe(tableText("transitions", []));
        expect(writeTables({ root, check: true })).toEqual([]);
    });

    it("refuses two rows that would be imported under one name", () => {
        expect(() => tableText("transitions", ["fade-in", "fade_in"])).toThrow("same name");
    });

    it("lists rows by their order, then as they came", () => {
        const rows = inOrder([
            { ORDER: 20, ROW: "late" },
            { ORDER: 10, ROW: "first" },
            { ORDER: 20, ROW: "later" },
        ]);

        expect(rows).toEqual(["first", "late", "later"]);
    });
});
