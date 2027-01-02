import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBinary, scanWithC, scanWithCFfi } from "@app/du/lib/engine";
import { levelThreads, PERFORMANCE_MODES, performanceCode } from "@app/du/lib/performance";
import type { ClonesizeResult } from "@app/du/lib/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { skip } from "@genesiscz/utils/test/skip";
import { makeCloneFixture } from "./clone-fixture";

const totals = (r: ClonesizeResult) => [
    r.files_scanned,
    r.naive_bytes,
    r.unique_bytes,
    r.unique_allocated_bytes,
    r.shared_bytes,
];

test("a mode's code is its place in the C enum", () => {
    expect(PERFORMANCE_MODES.map((mode) => performanceCode(mode))).toEqual([0, 1, 2, 3]);
    expect(performanceCode()).toBe(0);
});

test("an engine without a pacer gets the thread count of the level, from the load for auto", () => {
    const machine = { cpus: 16, load: 1 };

    expect(PERFORMANCE_MODES.map((mode) => levelThreads(mode, machine))).toEqual([4, 1, 2, 4]);
    expect(levelThreads("auto", { cpus: 16, load: 12 })).toBe(1);
    expect(levelThreads("auto", { cpus: 16, load: 8 })).toBe(2);
    expect(levelThreads("fast", { cpus: 2 })).toBe(2);
});

describe.skipIf(skip.onWindows || process.platform !== "darwin")("--performance", () => {
    const root = mkdtempSync(join(tmpdir(), "gt-du-performance-"));

    beforeAll(() => {
        makeCloneFixture(root);
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    test("every mode answers the same totals, with no more threads than it allows", () => {
        const expected = totals(scanWithCFfi({ path: root, threads: 1 }));

        for (const [performance, most] of [
            ["auto", 4],
            ["low", 1],
            ["balanced", 2],
            ["fast", 4],
        ] as const) {
            for (const scan of [scanWithCFfi, scanWithC]) {
                const result = scan({ path: root, performance });
                expect(totals(result)).toEqual(expected);
                expect(result.threads).toBeLessThanOrEqual(most);
            }
        }
    });

    test("--threads wins over the mode", () => {
        expect(scanWithCFfi({ path: root, performance: "low", threads: 6 }).threads).toBe(6);
    });

    test("workers that park and wake all the time lose no folder and never hang", () => {
        const args = [ensureBinary(), "--json", "--performance", "auto", root];
        const expected = totals(scanWithCFfi({ path: root, threads: 1 }));

        for (let i = 0; i < 40; i++) {
            const run = Bun.spawnSync(args, { env: { ...process.env, CLONESIZE_TEST_PACE_MS: "1" }, timeout: 20_000 });
            expect(run.exitCode).toBe(0);
            expect(totals(SafeJSON.parse(run.stdout.toString()) as ClonesizeResult)).toEqual(expected);
        }
    });

    test("an unknown mode is refused", () => {
        expect(Bun.spawnSync([ensureBinary(), "--performance", "turbo", root], { env: process.env }).exitCode).toBe(2);
    });
});
