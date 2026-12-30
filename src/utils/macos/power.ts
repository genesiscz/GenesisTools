import { logger } from "@genesiscz/utils/logger";
import { type DeskPresence, readDeskPresence } from "@genesiscz/utils/macos/desk-presence";
import { profiler } from "@genesiscz/utils/profile";

const prof = profiler.scope("power");

/**
 * The Mac's power signals: one pure parser per command text and one reader per signal, each with a deadline that
 * kills its child. `src/utils/power` asks only for the signals a rule needs (`readPowerSignals`).
 */

export type PowerSource = "ac" | "battery" | "ups";
export type ChargeState = "charging" | "discharging" | "charged" | "not-charging";

export interface BatteryReading {
    /** round(CurrentCapacity / MaxCapacity * 100): Apple silicon reports 100/100, Intel mAh/mAh. */
    percent: number;
    state: ChargeState;
    /** AvgTimeToEmpty; 65535 means unknown and reads as null. */
    minutesToEmpty: number | null;
    minutesToFull: number | null;
    cycleCount: number | null;
}

export interface PowerFlow {
    /** PowerTelemetryData.SystemPowerIn / 1000: what the wall gives now (0 on battery). */
    wallWatts: number | null;
    /** PowerTelemetryData.SystemLoad / 1000: what the Mac draws. */
    systemWatts: number | null;
    /** -(Voltage mV * InstantAmperage mA) / 1e6: positive while the battery gives power. */
    batteryWatts: number | null;
}

export interface AdapterReading {
    ratedWatts: number | null;
    name: string | null;
}

export interface BatterySignal {
    source: PowerSource;
    /** null: no internal battery (Mac mini, Studio). */
    battery: BatteryReading | null;
    /** null: on battery, or the adapter is not reported. */
    adapter: AdapterReading | null;
    flow: PowerFlow;
    reader: "ioreg" | "pmset";
}

export interface KeepAwakeOwner {
    pid: number;
    name: string;
    /** PreventUserIdleSystemSleep, PreventSystemSleep or PreventUserIdleDisplaySleep. */
    assertion: string;
    label: string | null;
    /** A macOS daemon (coreaudiod, powerd, mds, …): listed, never counted as "keep-awake is on". */
    system: boolean;
}

export interface KeepAwakeSignal {
    /** A process that is not a macOS daemon keeps the Mac awake (Amphetamine, caffeinate, a video call). */
    active: boolean;
    /** The names of those processes, once each. */
    by: string[];
    owners: KeepAwakeOwner[];
}

export interface LidSignal {
    lidClosed: boolean | null;
}

export type PowerMode = "low" | "automatic" | "high";

export interface PowerModeSignal {
    mode: PowerMode | null;
}

export interface ThermalSignal {
    /** "nominal", or the recorded warning level as pmset prints it. */
    level: string;
    /** CPU_Speed_Limit in % when pmset prints it. */
    cpuSpeedLimit: number | null;
    nominal: boolean;
}

/** Every signal by name. A new signal is one key here, one parser and one reader row in `POWER_SIGNAL_READERS`. */
export interface PowerSignals {
    battery: BatterySignal;
    lid: LidSignal;
    keepAwake: KeepAwakeSignal;
    powerMode: PowerModeSignal;
    thermal: ThermalSignal;
    /** Not power, but it decides the same thing: whether heavy work may start now. */
    presence: DeskPresence;
}

export type PowerSignalName = keyof PowerSignals;
export const POWER_SIGNAL_NAMES = [
    "battery",
    "lid",
    "keepAwake",
    "powerMode",
    "thermal",
    "presence",
] as const satisfies readonly PowerSignalName[];

/** A signal read: its value, or why it could not be read. A failed read never reads as a value. */
export type SignalRead<T> = { ok: true; value: T } | { ok: false; reason: string };

export type PowerSignalReads = { [K in PowerSignalName]?: SignalRead<PowerSignals[K]> };

/** The signals one decision run read. A signal that no condition needed is absent. */
export interface PowerSnapshot {
    /** Epoch ms of the read. */
    at: number;
    signals: PowerSignalReads;
}

/** Kept for the callers of the first reader (the daemon scheduler, transparent compress). */
export interface PowerState {
    source: PowerSource;
    /** The internal battery's charge, 0 to 100; null on a Mac without a battery. */
    batteryPercent: number | null;
}

export const POWER_READ_TIMEOUT_MS = 5_000;
const UNKNOWN_MINUTES = 65_535;

// ─── Parsers (pure) ─────────────────────────────────────────────────────────

/**
 * Reads `pmset -g batt`: "Now drawing from 'AC Power'" and " -InternalBattery-0 (id=…)\t18%; charging; …".
 * Null when the text names no power source.
 */
export function parsePmsetBatt(text: string): PowerState | null {
    const source = /drawing from '(AC|Battery|UPS) Power'/.exec(text);
    if (!source) {
        return null;
    }

    const percent = /InternalBattery-\d+[^\n]*?(\d{1,3})%;/.exec(text);
    return {
        source: source[1] === "AC" ? "ac" : source[1] === "UPS" ? "ups" : "battery",
        batteryPercent: percent ? Number(percent[1]) : null,
    };
}

/** `pmset -g batt` as a battery signal: percent and charge state only; no flow and no adapter. */
export function batterySignalFromPmset(text: string): BatterySignal | null {
    const state = parsePmsetBatt(text);
    if (!state) {
        return null;
    }

    const line = /InternalBattery-\d+[^\n]*/.exec(text)?.[0] ?? "";
    const charge = /\d{1,3}%;\s*([a-zA-Z ]+?);/.exec(line)?.[1]?.trim().toLowerCase() ?? null;
    const remaining = /(\d+):(\d{2}) remaining/.exec(line);
    const minutes = remaining ? Number(remaining[1]) * 60 + Number(remaining[2]) : null;
    const chargeState = pmsetChargeState({ charge, source: state.source });
    const battery: BatteryReading | null =
        state.batteryPercent === null
            ? null
            : {
                  percent: state.batteryPercent,
                  state: chargeState,
                  minutesToEmpty: chargeState === "discharging" ? minutes : null,
                  minutesToFull: chargeState === "charging" ? minutes : null,
                  cycleCount: null,
              };

    return {
        source: state.source,
        battery,
        adapter: null,
        flow: { wallWatts: null, systemWatts: null, batteryWatts: null },
        reader: "pmset",
    };
}

function pmsetChargeState(input: { charge: string | null; source: PowerSource }): ChargeState {
    if (input.charge === "charging") {
        return "charging";
    }

    if (input.charge === "charged" || input.charge === "finishing charge") {
        return "charged";
    }

    if (input.charge === "discharging" || input.source === "battery") {
        return "discharging";
    }

    return "not-charging";
}

/** The top-level `"Key" = value` lines of the first AppleSmartBattery entry; null when the text has none. */
function ioregBatteryProperties(text: string): Map<string, string> | null {
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((line) => /\+-o AppleSmartBattery\s/.test(line));
    if (start === -1) {
        return null;
    }

    const props = new Map<string, string>();
    for (const line of lines.slice(start + 1)) {
        if (/\+-o /.test(line)) {
            break;
        }

        const match = /^[\s|]*"([^"]+)" = (.*)$/.exec(line);
        if (match && !props.has(match[1])) {
            props.set(match[1], match[2].trim());
        }
    }

    return props;
}

/** An ioreg integer as a signed number: a negative mA prints as its unsigned 64-bit encoding. */
export function ioregSigned(text: string | undefined): number | null {
    if (text === undefined || !/^-?\d+$/.test(text)) {
        return null;
    }

    return Number(BigInt.asIntN(64, BigInt(text)));
}

function ioregBool(text: string | undefined): boolean | null {
    if (text === "Yes") {
        return true;
    }

    if (text === "No") {
        return false;
    }

    return null;
}

/** One key of an ioreg dictionary value (`{"Watts"=140,"Name"="…"}`): the raw value text, quotes stripped. */
function ioregDictValue(dict: string | undefined, key: string): string | undefined {
    if (dict === undefined) {
        return undefined;
    }

    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`"${escaped}"=("[^"]*"|[^,}]*)`).exec(dict);
    if (!match) {
        return undefined;
    }

    return match[1].startsWith('"') ? match[1].slice(1, -1) : match[1];
}

function minutesOrNull(value: number | null): number | null {
    if (value === null || value < 0 || value >= UNKNOWN_MINUTES) {
        return null;
    }

    return value;
}

function watts(milli: number | null): number | null {
    if (milli === null) {
        return null;
    }

    return Math.round(milli / 10) / 100;
}

/**
 * Reads `ioreg -rn AppleSmartBattery`. Null when the text has no AppleSmartBattery entry (a Mac without a battery,
 * or a failed command).
 */
export function parseIoregBattery(text: string): BatterySignal | null {
    const props = ioregBatteryProperties(text);
    if (!props) {
        return null;
    }

    // No ExternalConnected names no source: null, so the reader asks `pmset -g batt` instead of guessing AC.
    const external = ioregBool(props.get("ExternalConnected"));
    if (external === null) {
        return null;
    }

    const source: PowerSource = external ? "ac" : "battery";
    const installed = ioregBool(props.get("BatteryInstalled")) !== false;
    const current = ioregSigned(props.get("CurrentCapacity"));
    const max = ioregSigned(props.get("MaxCapacity"));
    const battery: BatteryReading | null =
        installed && current !== null && max !== null && max > 0
            ? {
                  percent: Math.max(0, Math.min(100, Math.round((current / max) * 100))),
                  state: ioregChargeState({
                      external,
                      charging: ioregBool(props.get("IsCharging")),
                      full: ioregBool(props.get("FullyCharged")),
                  }),
                  minutesToEmpty: minutesOrNull(ioregSigned(props.get("AvgTimeToEmpty"))),
                  minutesToFull: minutesOrNull(ioregSigned(props.get("AvgTimeToFull"))),
                  cycleCount: ioregSigned(props.get("CycleCount")),
              }
            : null;

    const adapterDict = props.get("AdapterDetails");
    const adapter: AdapterReading | null =
        source === "battery" || adapterDict === undefined
            ? null
            : {
                  ratedWatts: ioregSigned(ioregDictValue(adapterDict, "Watts")),
                  name: ioregDictValue(adapterDict, "Name") ?? null,
              };

    const telemetry = props.get("PowerTelemetryData");
    const voltage = ioregSigned(props.get("Voltage"));
    const amperage = ioregSigned(props.get("InstantAmperage")) ?? ioregSigned(props.get("Amperage"));
    const batteryWatts =
        battery !== null && voltage !== null && amperage !== null ? watts(-(voltage * amperage) / 1000) : null;

    return {
        source,
        battery,
        adapter,
        flow: {
            wallWatts: watts(ioregSigned(ioregDictValue(telemetry, "SystemPowerIn"))),
            systemWatts: watts(ioregSigned(ioregDictValue(telemetry, "SystemLoad"))),
            batteryWatts: batteryWatts === 0 ? 0 : batteryWatts,
        },
        reader: "ioreg",
    };
}

function ioregChargeState(input: {
    external: boolean | null;
    charging: boolean | null;
    full: boolean | null;
}): ChargeState {
    if (input.external === false) {
        return "discharging";
    }

    if (input.charging === true) {
        return "charging";
    }

    if (input.full === true) {
        return "charged";
    }

    return "not-charging";
}

/** Reads `ioreg -r -k AppleClamshellState -d 1`: `"AppleClamshellState" = Yes` means the lid is closed. */
export function parseClamshell(text: string): boolean | null {
    const match = /"AppleClamshellState" = (Yes|No)/.exec(text);
    if (!match) {
        return null;
    }

    return match[1] === "Yes";
}

const KEEP_AWAKE_ASSERTIONS = new Set([
    "PreventUserIdleSystemSleep",
    "PreventSystemSleep",
    "PreventUserIdleDisplaySleep",
    "NoIdleSleepAssertion",
    "NoDisplaySleepAssertion",
]);

/** macOS daemons that hold sleep assertions on their own (audio, display on, Spotlight). Listed, never counted. */
export const SYSTEM_ASSERTION_OWNERS: ReadonlySet<string> = new Set([
    "coreaudiod",
    "powerd",
    "mds",
    "mds_stores",
    "WindowServer",
    "sharingd",
    "useractivityd",
    "bluetoothd",
    "backupd",
    "apsd",
    "locationd",
    "airportd",
    "remoted",
    "softwareupdated",
    "kernel_task",
    "UserEventAgent",
    "loginwindow",
    "symptomsd",
    "rapportd",
    "nsurlsessiond",
    "cloudd",
    "bird",
    "Finder",
]);

/** Reads `pmset -g assertions`: the processes listed by owner that keep the Mac or its display awake. */
export function parsePmsetAssertions(text: string): KeepAwakeSignal {
    const owners: KeepAwakeOwner[] = [];
    for (const line of text.split(/\r?\n/)) {
        const match = /^\s*pid (\d+)\((.+?)\): \[[^\]]*\]\s+\S+\s+(\w+)(?: named: "(.*)")?/.exec(line);
        if (!match || !KEEP_AWAKE_ASSERTIONS.has(match[3])) {
            continue;
        }

        owners.push({
            pid: Number(match[1]),
            name: match[2],
            assertion: match[3],
            label: match[4] ?? null,
            system: SYSTEM_ASSERTION_OWNERS.has(match[2]),
        });
    }

    const by = [...new Set(owners.filter((owner) => !owner.system).map((owner) => owner.name))];
    return { active: by.length > 0, by, owners };
}

/** Reads `pmset -g`: "lowpowermode 1", or "powermode N" (0 automatic, 1 low, 2 high). */
export function parsePowerMode(text: string): PowerMode | null {
    const low = /^\s*lowpowermode\s+(\d+)/m.exec(text);
    if (low?.[1] === "1") {
        return "low";
    }

    const mode = /^\s*powermode\s+(\d+)/m.exec(text);
    if (mode) {
        const byNumber: Record<string, PowerMode> = { "0": "automatic", "1": "low", "2": "high" };
        return byNumber[mode[1]] ?? null;
    }

    if (low) {
        return "automatic";
    }

    return null;
}

/** Reads `pmset -g therm`. "No thermal warning level has been recorded" is nominal. */
export function parsePmsetTherm(text: string): ThermalSignal | null {
    const speed = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(text);
    const cpuSpeedLimit = speed ? Number(speed[1]) : null;
    const throttled = cpuSpeedLimit !== null && cpuSpeedLimit < 100;
    if (/No thermal warning level has been recorded/i.test(text)) {
        return { level: "nominal", cpuSpeedLimit, nominal: !throttled };
    }

    const recorded = /thermal warning level[^\n]*?(?:=|:|set to|is)\s*([^\n.]+)/i.exec(text);
    if (!recorded) {
        if (cpuSpeedLimit === null) {
            return null;
        }

        return { level: "nominal", cpuSpeedLimit, nominal: !throttled };
    }

    const level = recorded[1].trim();
    const nominalLevel = level === "0" || /^nominal$/i.test(level);
    return { level: nominalLevel ? "nominal" : level, cpuSpeedLimit, nominal: nominalLevel && !throttled };
}

// ─── Readers (one spawn each, 5 s deadline that kills the child) ────────────

interface CommandText {
    ok: boolean;
    stdout: string;
    reason: string;
}

function spawnReader(argv: string[]) {
    return Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
}

async function runPowerCommand(argv: string[], timeoutMs = POWER_READ_TIMEOUT_MS): Promise<CommandText> {
    if (process.platform !== "darwin") {
        return { ok: false, stdout: "", reason: "not macOS" };
    }

    let child: ReturnType<typeof spawnReader>;
    try {
        child = spawnReader(argv);
    } catch (err) {
        logger.debug({ err, argv }, "power: could not start the reader");
        return { ok: false, stdout: "", reason: `${argv.join(" ")} did not start` };
    }

    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
    }, timeoutMs);
    try {
        const [stdout, stderr, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
        ]);
        if (timedOut) {
            logger.warn({ argv, timeoutMs }, "power: the reader passed its deadline and was killed");
            return { ok: false, stdout, reason: `${argv.join(" ")} took longer than ${timeoutMs} ms` };
        }

        if (code !== 0) {
            logger.debug({ argv, code, stderr }, "power: the reader failed");
            return { ok: false, stdout, reason: `${argv.join(" ")} exited ${code}` };
        }

        return { ok: true, stdout, reason: "" };
    } finally {
        clearTimeout(timer);
    }
}

function failed<T>(reason: string): SignalRead<T> {
    return { ok: false, reason };
}

/**
 * ioreg first (flow, adapter, cycle count); `pmset -g batt` when ioreg fails or names no source (a desktop Mac lists
 * no battery, and its pmset names AC). A failed read when neither names the source: never a guessed AC.
 */
export async function readBatterySignal(
    run: (argv: string[]) => Promise<CommandText> = runPowerCommand
): Promise<SignalRead<BatterySignal>> {
    const ioreg = await run(["/usr/sbin/ioreg", "-rn", "AppleSmartBattery"]);
    const fromIoreg = ioreg.ok ? parseIoregBattery(ioreg.stdout) : null;
    if (fromIoreg) {
        return { ok: true, value: fromIoreg };
    }

    const pmset = await run(["/usr/bin/pmset", "-g", "batt"]);
    const fromPmset = pmset.ok ? batterySignalFromPmset(pmset.stdout) : null;
    if (fromPmset) {
        return { ok: true, value: fromPmset };
    }

    logger.warn({ ioreg: ioreg.reason, pmset: pmset.reason || "named no power source" }, "power: no battery reading");
    return failed(pmset.reason || ioreg.reason || "neither ioreg nor pmset -g batt named the power source");
}

export async function readLidSignal(): Promise<SignalRead<LidSignal>> {
    const result = await runPowerCommand(["/usr/sbin/ioreg", "-r", "-k", "AppleClamshellState", "-d", "1"]);
    if (!result.ok) {
        return failed(result.reason);
    }

    // A Mac without a lid lists no AppleClamshellState: the lid is not closed.
    return { ok: true, value: { lidClosed: parseClamshell(result.stdout) } };
}

export async function readKeepAwakeSignal(): Promise<SignalRead<KeepAwakeSignal>> {
    const result = await runPowerCommand(["/usr/bin/pmset", "-g", "assertions"]);
    if (!result.ok) {
        return failed(result.reason);
    }

    return { ok: true, value: parsePmsetAssertions(result.stdout) };
}

export async function readPowerModeSignal(): Promise<SignalRead<PowerModeSignal>> {
    const result = await runPowerCommand(["/usr/bin/pmset", "-g"]);
    if (!result.ok) {
        return failed(result.reason);
    }

    return { ok: true, value: { mode: parsePowerMode(result.stdout) } };
}

export async function readThermalSignal(): Promise<SignalRead<ThermalSignal>> {
    const result = await runPowerCommand(["/usr/bin/pmset", "-g", "therm"]);
    if (!result.ok) {
        return failed(result.reason);
    }

    const value = parsePmsetTherm(result.stdout);
    if (!value) {
        return failed("pmset -g therm printed no thermal state");
    }

    return { ok: true, value };
}

/** Never a failed read: a Mac too busy to answer says null, and the rule then counts it as used. */
export async function readPresenceSignal(): Promise<SignalRead<DeskPresence>> {
    return { ok: true, value: await readDeskPresence() };
}

export const POWER_SIGNAL_READERS: { [K in PowerSignalName]: () => Promise<SignalRead<PowerSignals[K]>> } = {
    battery: readBatterySignal,
    lid: readLidSignal,
    keepAwake: readKeepAwakeSignal,
    powerMode: readPowerModeSignal,
    thermal: readThermalSignal,
    presence: readPresenceSignal,
};

/** Reads the named signals at once (in parallel). A signal not named stays absent from the snapshot. */
export async function readPowerSignals(
    names: Iterable<PowerSignalName> = POWER_SIGNAL_NAMES,
    readers: Partial<typeof POWER_SIGNAL_READERS> = {}
): Promise<PowerSnapshot> {
    const wanted = [...new Set(names)];
    const signals: PowerSignalReads = {};
    const at = Date.now();
    await prof.measureAsync(`read ${wanted.join(",")}`, () =>
        Promise.all(wanted.map((name) => readInto({ name, signals, readers })))
    );
    return { at, signals };
}

async function readInto<K extends PowerSignalName>(input: {
    name: K;
    signals: { [P in K]?: SignalRead<PowerSignals[P]> };
    readers: Partial<typeof POWER_SIGNAL_READERS>;
}): Promise<void> {
    const reader: () => Promise<SignalRead<PowerSignals[K]>> =
        input.readers[input.name] ?? POWER_SIGNAL_READERS[input.name];
    try {
        input.signals[input.name] = await reader();
    } catch (err) {
        logger.warn({ err, signal: input.name }, "power: a signal reader threw");
        input.signals[input.name] = failed(`the ${input.name} reader threw`);
    }
}

/**
 * The Mac's power source and battery charge, or null when no reader names a source.
 * A thin wrapper of `readBatterySignal`; transparent compress keeps its own fail-closed rule on the null.
 */
export async function readPowerState(): Promise<PowerState | null> {
    const read = await readBatterySignal();
    if (!read.ok) {
        return null;
    }

    return { source: read.value.source, batteryPercent: read.value.battery?.percent ?? null };
}
