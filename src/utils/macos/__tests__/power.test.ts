import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import {
    batterySignalFromPmset,
    ioregSigned,
    parseClamshell,
    parseIoregBattery,
    parsePmsetAssertions,
    parsePmsetBatt,
    parsePmsetTherm,
    parsePowerMode,
    readBatterySignal,
    readPowerSignals,
} from "@genesiscz/utils/macos/power";

const fixtures = join(moduleDir(import.meta), "fixtures", "power");

function fixture(name: string): string {
    return readFileSync(join(fixtures, name), "utf8");
}

describe("parseIoregBattery", () => {
    test("a live capture on AC at 100 %", () => {
        const signal = parseIoregBattery(fixture("ioreg-battery-ac.txt"));
        expect(signal).toEqual({
            source: "ac",
            battery: { percent: 100, state: "charged", minutesToEmpty: null, minutesToFull: null, cycleCount: 277 },
            adapter: { ratedWatts: 140, name: "140W USB-C Power Adapter" },
            flow: { wallWatts: 76.8, systemWatts: 76.8, batteryWatts: 0 },
            reader: "ioreg",
        });
    });

    test("on battery: unsigned 64-bit amperage reads as a negative mA, so the battery gives power", () => {
        const signal = parseIoregBattery(fixture("ioreg-battery-discharging.txt"));
        expect(signal?.source).toBe("battery");
        expect(signal?.battery).toEqual({
            percent: 64,
            state: "discharging",
            minutesToEmpty: 180,
            minutesToFull: null,
            cycleCount: 277,
        });
        expect(signal?.adapter).toBeNull();
        expect(signal?.flow).toEqual({ wallWatts: 0, systemWatts: 25.76, batteryWatts: 25.76 });
    });

    test("a live capture on battery: InstantAmperage, SystemPowerIn and SystemLoad agree on 69 W", () => {
        const signal = parseIoregBattery(fixture("ioreg-battery-live-discharging.txt"));
        expect(signal).toEqual({
            source: "battery",
            battery: { percent: 100, state: "discharging", minutesToEmpty: 72, minutesToFull: null, cycleCount: 277 },
            adapter: null,
            flow: { wallWatts: 0, systemWatts: 69.01, batteryWatts: 69.01 },
            reader: "ioreg",
        });
        expect(batterySignalFromPmset(fixture("pmset-batt-live-discharging.txt"))?.battery).toMatchObject({
            percent: 100,
            state: "discharging",
            minutesToEmpty: 86,
        });
    });

    test("an entry without ExternalConnected names no source: null, so the reader asks pmset", () => {
        const text = fixture("ioreg-battery-ac.txt")
            .split("\n")
            .filter((line) => !line.includes("ExternalConnected"))
            .join("\n");
        expect(parseIoregBattery(text)).toBeNull();
    });

    test("no AppleSmartBattery entry is null", () => {
        expect(parseIoregBattery("")).toBeNull();
        expect(parseIoregBattery("+-o IOPMrootDomain  <class IOPMrootDomain>\n")).toBeNull();
    });

    test("ioregSigned reads the unsigned encoding of a negative number", () => {
        expect(ioregSigned("18446744073709549616")).toBe(-2000);
        expect(ioregSigned("1500")).toBe(1500);
        expect(ioregSigned("Yes")).toBeNull();
        expect(ioregSigned(undefined)).toBeNull();
    });
});

describe("pmset batt", () => {
    test("parsePmsetBatt keeps its shape", () => {
        expect(parsePmsetBatt(fixture("pmset-batt-ac.txt"))).toEqual({ source: "ac", batteryPercent: 100 });
        expect(parsePmsetBatt(fixture("pmset-batt-discharging.txt"))).toEqual({
            source: "battery",
            batteryPercent: 64,
        });
        expect(parsePmsetBatt("Now drawing from 'UPS Power'\n")).toEqual({ source: "ups", batteryPercent: null });
        expect(parsePmsetBatt("garbage")).toBeNull();
    });

    test("batterySignalFromPmset is the fallback battery signal", () => {
        expect(batterySignalFromPmset(fixture("pmset-batt-discharging.txt"))).toEqual({
            source: "battery",
            battery: { percent: 64, state: "discharging", minutesToEmpty: 180, minutesToFull: null, cycleCount: null },
            adapter: null,
            flow: { wallWatts: null, systemWatts: null, batteryWatts: null },
            reader: "pmset",
        });
        expect(batterySignalFromPmset(fixture("pmset-batt-ac.txt"))?.battery?.state).toBe("charged");
    });
});

describe("readBatterySignal", () => {
    const ioregWithoutBattery = { ok: true, stdout: "+-o IOPMrootDomain  <class IOPMrootDomain>\n", reason: "" };
    const isIoreg = (argv: string[]) => argv[0].endsWith("ioreg");

    test("ioreg lists no battery and pmset fails: a failed read, never a guessed AC", async () => {
        const read = await readBatterySignal(async (argv) =>
            isIoreg(argv) ? ioregWithoutBattery : { ok: false, stdout: "", reason: "pmset -g batt exited 1" }
        );
        expect(read).toEqual({ ok: false, reason: "pmset -g batt exited 1" });
    });

    test("a desktop Mac: ioreg lists no battery, and pmset names AC", async () => {
        const read = await readBatterySignal(async (argv) =>
            isIoreg(argv) ? ioregWithoutBattery : { ok: true, stdout: "Now drawing from 'AC Power'\n", reason: "" }
        );
        expect(read).toMatchObject({ ok: true, value: { source: "ac", reader: "pmset" } });
    });
});

describe("other signals", () => {
    test("clamshell", () => {
        expect(parseClamshell(fixture("ioreg-clamshell.txt"))).toBe(false);
        expect(parseClamshell('"AppleClamshellState" = Yes')).toBe(true);
        expect(parseClamshell("")).toBeNull();
    });

    test("assertions: caffeinate and Amphetamine count, macOS daemons are listed but flagged", () => {
        const signal = parsePmsetAssertions(fixture("pmset-assertions.txt"));
        expect(signal.active).toBe(true);
        expect(signal.by).toEqual(["caffeinate", "Amphetamine"]);
        const system = signal.owners.filter((owner) => owner.system).map((owner) => owner.name);
        expect(new Set(system)).toEqual(new Set(["coreaudiod", "powerd"]));
        expect(signal.owners.some((owner) => owner.name === "mds")).toBe(false);
        expect(signal.owners.find((owner) => owner.name === "Amphetamine")?.label).toBe(
            "Amphetamine (Single-Use - System)"
        );
    });

    test("assertions with only system owners are not active", () => {
        const text =
            'Listed by owning process:\n   pid 359(powerd): [0x0009286c00018271] 08:39:04 PreventUserIdleSystemSleep named: "Powerd - Prevent sleep while display is on"\n';
        expect(parsePmsetAssertions(text)).toMatchObject({ active: false, by: [] });
    });

    test("power mode", () => {
        expect(parsePowerMode(fixture("pmset-g.txt"))).toBe("high");
        expect(parsePowerMode(" lowpowermode         1\n")).toBe("low");
        expect(parsePowerMode(" lowpowermode         0\n")).toBe("automatic");
        expect(parsePowerMode(" powermode            1\n")).toBe("low");
        expect(parsePowerMode("")).toBeNull();
    });

    test("thermal", () => {
        expect(parsePmsetTherm(fixture("pmset-therm.txt"))).toEqual({
            level: "nominal",
            cpuSpeedLimit: null,
            nominal: true,
        });
        expect(parsePmsetTherm("Thermal Warning Level set to 2.\nCPU_Speed_Limit \t= 70\n")).toEqual({
            level: "2",
            cpuSpeedLimit: 70,
            nominal: false,
        });
        expect(parsePmsetTherm("CPU_Scheduler_Limit \t= 100\nCPU_Speed_Limit \t= 100\n")?.nominal).toBe(true);
        expect(parsePmsetTherm("")).toBeNull();
    });
});

describe("readPowerSignals", () => {
    test("reads only the named signals, and a throwing reader becomes a failed read", async () => {
        const snapshot = await readPowerSignals(["lid", "thermal"], {
            lid: async () => ({ ok: true, value: { lidClosed: true } }),
            thermal: async () => {
                throw new Error("boom");
            },
        });
        expect(Object.keys(snapshot.signals).sort()).toEqual(["lid", "thermal"]);
        expect(snapshot.signals.lid).toEqual({ ok: true, value: { lidClosed: true } });
        expect(snapshot.signals.thermal?.ok).toBe(false);
    });
});

describe("desk presence", () => {
    test.skipIf(process.platform !== "darwin")(
        "is read with the scheduler's PATH, which has no /usr/sbin",
        async () => {
            const module = join(import.meta.dir, "..", "desk-presence.ts");
            const code = `import { readDeskPresence } from "${module}"; console.log((await readDeskPresence()).idleSeconds);`;
            const child = Bun.spawn([process.execPath, "-e", code], {
                env: { ...process.env, PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" },
                stdout: "pipe",
                stderr: "ignore",
            });
            expect((await new Response(child.stdout).text()).trim()).toMatch(/^\d+$/);
        },
        30_000
    );
});
