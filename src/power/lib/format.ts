import {
    conditionText,
    detectorOf,
    type PauseState,
    POWER_SIGNAL_NAMES,
    type PowerSignalName,
    type PowerSnapshot,
    type PresetDef,
    signalValue,
    wholeReadFailure,
} from "@genesiscz/utils/power";
import type { PowerGateView, PowerView } from "@genesiscz/utils/power/api";
import type { StatusRow } from "@genesiscz/utils/power/define";
import { clock, readFailure } from "@genesiscz/utils/power/words";

/** `20:15:03`, local time: the monitor's tick stamp. */
export function clockSeconds(at: number): string {
    return `${clock(at)}:${String(new Date(at).getSeconds()).padStart(2, "0")}`;
}

/** The "Power now" rows of the status: one [label, value] per fact; a failed read says why. */
export function powerRows(snapshot: PowerSnapshot): StatusRow[] {
    return POWER_SIGNAL_NAMES.flatMap((name) => signalRows(name, snapshot));
}

function signalRows<K extends PowerSignalName>(name: K, snapshot: PowerSnapshot): StatusRow[] {
    const detector = detectorOf(name);
    const value = signalValue(snapshot, name);
    return value === null ? [[detector.label, readFailure(snapshot.signals[name])]] : detector.rows(value);
}

/** One monitor line: `20:15:03 battery 64% discharging · wall 0.0 W · system 8.2 W · lid open · …`. */
export function statusLine(snapshot: PowerSnapshot): string {
    const parts = POWER_SIGNAL_NAMES.map((name) => signalShort(name, snapshot)).filter((part) => part !== null);
    if (!snapshot.signals.battery?.ok) {
        parts.unshift(`power ${readFailure(snapshot.signals.battery)}`);
    }

    return `${clockSeconds(snapshot.at)} ${parts.join(" · ")}`;
}

function signalShort<K extends PowerSignalName>(name: K, snapshot: PowerSnapshot): string | null {
    const value = signalValue(snapshot, name);
    return value === null ? null : detectorOf(name).short(value);
}

/** "active", or one line per paused scope: `all: paused until 22:15 by cli (release day)`. */
export function pauseLines(pauses: PauseState): string[] {
    const lines: string[] = [];
    for (const [scope, pause] of Object.entries(pauses.pauses)) {
        if (!pause) {
            continue;
        }

        const until = pause.until === null ? "until resumed" : `until ${clock(pause.until)}`;
        const reason = pause.reason ? ` (${pause.reason})` : "";
        lines.push(`${scope}: paused ${until} by ${pause.by}${reason}`);
    }

    return lines;
}

/** `on=battery,below=90 OR below=30`: a preset's conditions in the CLI form. */
export function presetText(def: PresetDef): string {
    if (def.holdWhen.length === 0) {
        return "never holds";
    }

    return def.holdWhen.map((condition) => conditionText(condition)).join(" OR ");
}

/** The rule a gate follows: `preset "battery-under-90" (the dev default)`, or "no rule". */
export function ruleText(gate: PowerGateView): string {
    const rule = gate.rule;
    if (!rule) {
        return gate.info.ungated === null ? "no rule" : "never held";
    }

    const origin =
        rule.origin.kind === "gate"
            ? rule.origin.key === gate.info.id
                ? "own rule"
                : `from ${rule.origin.key}`
            : `${rule.origin.domain} default`;
    const what =
        rule.preset === null
            ? rule.holdWhen.map((condition) => conditionText(condition)).join(" OR ")
            : `preset ${rule.preset}`;
    return `${what} (${origin})`;
}

/** The gates the rules would hold under this view's reading, if the work started now. */
export function heldGates(view: PowerView): PowerGateView[] {
    return view.gates.filter((gate) => !gate.verdict.run);
}

/** The words after "Saved." for a change: what would not start now, or that the reading failed (the change still stands). */
export function savedStatus(view: PowerView): string {
    const failure = wholeReadFailure(view.read);
    if (failure !== null) {
        return `Current power status unavailable (${failure}).`;
    }

    return `${heldGates(view).length} pieces of work would not start now.`;
}

/** The gates whose id is the given one, or that a `<prefix>.*` pattern or a bare family name covers. */
export function matchGates<G extends { info: { id: string; family: string } }>(
    gates: readonly G[],
    query: string
): G[] {
    if (query.endsWith(".*")) {
        const prefix = query.slice(0, -1);
        return gates.filter((gate) => gate.info.id.startsWith(prefix));
    }

    const exact = gates.filter((gate) => gate.info.id === query);
    if (exact.length > 0) {
        return exact;
    }

    return gates.filter((gate) => gate.info.family === query);
}

/** `10m` as the daemon's `every 10 minutes`; null when it is not a whole number of seconds or under 1 minute. */
export function daemonEvery(ms: number): string | null {
    if (!Number.isFinite(ms) || ms < 60_000) {
        return null;
    }

    if (ms % 3_600_000 === 0) {
        const hours = ms / 3_600_000;
        return `every ${hours} hour${hours === 1 ? "" : "s"}`;
    }

    if (ms % 60_000 === 0) {
        const minutes = ms / 60_000;
        return `every ${minutes} minute${minutes === 1 ? "" : "s"}`;
    }

    if (ms % 1000 === 0) {
        return `every ${ms / 1000} seconds`;
    }

    return null;
}
