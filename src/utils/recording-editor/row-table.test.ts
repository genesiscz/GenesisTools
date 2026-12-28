import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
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

    it("lists rows by their order, then as they came", () => {
        const rows = inOrder([
            { ORDER: 20, ROW: "late" },
            { ORDER: 10, ROW: "first" },
            { ORDER: 20, ROW: "later" },
        ]);

        expect(rows).toEqual(["first", "late", "later"]);
    });
});
