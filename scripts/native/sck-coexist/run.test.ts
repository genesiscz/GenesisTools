import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLocalDate } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import {
    aggressorFailure,
    attributeStop,
    axToolFailure,
    boundedRun,
    capturePath,
    defaultArms,
    pieceWatcher,
    selectArms,
    summarize,
    VictimRecord,
} from "./run";

const row = (event: string, extra: Record<string, unknown> = {}) => ({ event, t: 0, ...extra });

describe("sck-coexist runner", () => {
    test("only an exit step may be seen after the stop it caused", () => {
        expect(attributeStop([{ name: "spawn", at: 1200 }], 1000)).toBeNull();
        expect(attributeStop([{ name: "exit", at: 1200 }], 1000)).toEqual({ step: "exit", lagMs: -200 });
        expect(attributeStop([{ name: "spawn", at: 900 }], 1000)).toEqual({ step: "spawn", lagMs: 100 });
    });

    test("an arm that did not finish its step says why, and a finished one says nothing", () => {
        const up = [row("state", { state: "recording" })];
        const run = { code: 0, ok: true, rows: up, switches: 0, rotates: 0 };

        expect(axToolFailure(run)).toBeNull();
        expect(axToolFailure({ ...run, code: null })).not.toBeNull();
        expect(axToolFailure({ ...run, ok: false })).not.toBeNull();
        expect(axToolFailure({ ...run, endedEarly: "stream-failed" })).not.toBeNull();
        expect(axToolFailure({ ...run, rows: [] })).not.toBeNull();
        expect(axToolFailure({ ...run, switches: 2 })).not.toBeNull();
        expect(axToolFailure({ ...run, rotates: 1 })).not.toBeNull();
        expect(aggressorFailure(0, [row("exiting")])).toBeNull();
        expect(aggressorFailure(2, [row("failed")])).not.toBeNull();
        expect(aggressorFailure(0, [row("own-stream-stopped"), row("exiting")])).not.toBeNull();
    });

    test("an incomplete run is counted apart from the runs the victim survived", () => {
        const survived = { arm: "A4", killed: false, invalid: null, followed: null, code: null, lagMs: null };
        const table = summarize([survived, { ...survived, invalid: "the aggressor failed (exit 2)" }], ["A4"]);

        expect(table[0].slice(2, 5)).toEqual(["1", "0", "1"]);
    });

    test("the default selection leaves the two-display arm out on one display", () => {
        expect(defaultArms(1)).not.toContain("A10");
        expect(defaultArms(2)).toContain("A10");
        expect(defaultArms(2)).not.toContain("A9");
    });

    test("a Mac whose displays could not be listed runs no batch", () => {
        expect(selectArms(undefined, 0)).toHaveProperty("problem");
        expect(selectArms(["A4"], 0)).toHaveProperty("problem");
        expect(selectArms(["A10"], 1)).toHaveProperty("problem");
        expect(selectArms(undefined, 1)).toEqual({ arms: defaultArms(1) });
    });

    test("piece folders of earlier recordings in a reused home are not new pieces", () => {
        const root = mkdtempSync(join(tmpdir(), "sck-coexist-"));

        for (let n = 1; n <= 6; n++) {
            mkdirSync(join(root, "earlier", ".piece", `d1-${n}`), { recursive: true });
        }

        const newPieces = pieceWatcher(root);
        expect(newPieces()).toEqual([]);
        mkdirSync(join(root, "now", ".piece", "d1-1"), { recursive: true });
        expect(newPieces()).toEqual(["now/d1-1"]);
    });

    test("the capture path is read from the day the run started, not only from today", () => {
        const home = mkdtempSync(join(tmpdir(), "sck-coexist-"));
        const since = Date.now() - 2 * 86_400_000;
        const logs = genesisToolsDirIn(home, "logs");
        mkdirSync(logs, { recursive: true });
        writeFileSync(
            join(logs, `${formatLocalDate(new Date(since))}.log`),
            `${SafeJSON.stringify({ time: since + 1, msg: "one capture process per piece" })}\n`
        );
        writeFileSync(join(logs, `${formatLocalDate(new Date())}.log`), "");

        expect(capturePath(home, since)).toEqual({ path: "one capture process per piece" });
    });

    test("a pipe that another process holds open does not outlast the deadline", async () => {
        const started = Date.now();
        const result = await boundedRun({
            argv: ["sh", "-c", "echo first; sleep 4 & exec sleep 4"],
            timeoutMs: 100,
            drainMs: 100,
        });

        expect(result).toEqual({ code: null, stdout: "first" });
        expect(Date.now() - started).toBeLessThan(3000);
    });

    test("a victim that ignores SIGTERM is killed, and one that outlives SIGKILL stops the batch", async () => {
        const signals: string[] = [];
        const stubborn: VictimRecord = new VictimRecord("r1", (name) => {
            signals.push(name);

            if (name === "SIGKILL") {
                stubborn.exited(137);
            }
        });
        const immortal = new VictimRecord("r2", () => {});

        await stubborn.stop({ termMs: 10, killMs: 10 });

        expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
        await expect(immortal.stop({ termMs: 10, killMs: 10 })).rejects.toThrow("SIGKILL");
    });
});
