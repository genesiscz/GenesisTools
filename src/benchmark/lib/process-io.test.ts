import { describe, expect, it } from "bun:test";
import { measureCommand, watchProcesses } from "./process-io";

const used = (cpuMs: number, bytes: number) => ({
    cpuMs,
    diskReadBytes: bytes,
    diskWrittenBytes: bytes,
    footprintBytes: 0,
    peakFootprintBytes: 0,
});

describe("measureCommand", () => {
    it("stops a command that does not end and says so", async () => {
        await expect(measureCommand(["sleep", "30"], { timeoutMs: 200 })).rejects.toThrow("no end within 200 ms");
    });

    it("does not wait for a process that was left behind with the output open", async () => {
        await expect(measureCommand(["sh", "-c", "sleep 30 & exit 0"], { timeoutMs: 300 })).rejects.toThrow(
            "no end within 300 ms"
        );
    }, 10_000);
});

describe("watchProcesses", () => {
    it("does not count earlier work of a process that could not be read in the first round", async () => {
        let round = -1;
        const watched = await watchProcesses({
            seconds: 0.2,
            everyMs: 20,
            sources: {
                list: () => {
                    round++;
                    return [
                        {
                            pid: 7,
                            ppid: 1,
                            pgid: 7,
                            uid: 501,
                            name: "late",
                            command: null,
                            tty: null,
                            startMs: 1,
                            zombie: false,
                            state: "S",
                        },
                    ];
                },
                resources: () => (round === 0 ? null : used(900, 9_000_000)),
                command: () => "late",
            },
        });

        expect(watched.map(({ cpuMs, readMb }) => ({ cpuMs, readMb }))).toEqual([{ cpuMs: 0, readMb: 0 }]);
    });

    it("keeps two processes that had the same pid apart", async () => {
        const rounds = [
            { startMs: 1, command: "old", cost: used(100, 5_000_000) },
            { startMs: 2, command: "new", cost: used(5, 1_000_000) },
        ];
        let round = -1;
        const current = () => rounds[Math.min(round, rounds.length - 1)];

        const watched = await watchProcesses({
            seconds: 0.2,
            everyMs: 20,
            sources: {
                list: () => {
                    round++;
                    return [
                        {
                            pid: 42,
                            ppid: 1,
                            pgid: 42,
                            uid: 501,
                            name: current().command,
                            command: null,
                            tty: null,
                            startMs: current().startMs,
                            zombie: false,
                            state: "S",
                        },
                    ];
                },
                resources: () => current().cost,
                command: () => current().command,
            },
        });

        expect(watched.map(({ command, cpuMs, readMb }) => ({ command, cpuMs, readMb }))).toEqual([
            { command: "old", cpuMs: 0, readMb: 0 },
            { command: "new", cpuMs: 5, readMb: 1 },
        ]);
    });
});
