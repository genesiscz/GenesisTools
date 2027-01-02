import { formatDuration } from "@genesiscz/utils/format";
import type { PowerSnapshot, SignalRead } from "@genesiscz/utils/macos/power";
import { conditionText, type PauseState, type PresetDef, wholeReadFailure } from "@genesiscz/utils/power";
import type { PowerGateView, PowerView } from "@genesiscz/utils/power/api";

/** `20:15`, local time. */
export function clock(at: number): string {
    const date = new Date(at);
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** `20:15:03`, local time: the monitor's tick stamp. */
export function clockSeconds(at: number): string {
    return `${clock(at)}:${String(new Date(at).getSeconds()).padStart(2, "0")}`;
}

export function formatWatts(watts: number | null): string {
    if (watts === null) {
        return "—";
    }

    return `${watts.toFixed(1)} W`;
}

export function formatMinutes(minutes: number | null): string {
    if (minutes === null) {
        return "—";
    }

    return formatDuration(minutes * 60_000, "ms", "hm-smart");
}

function failed<T>(read: SignalRead<T> | undefined): string {
    if (!read) {
        return "not read";
    }

    return read.ok ? "" : `unknown (${read.reason})`;
}

/** The "Power now" rows of the status: one [label, value] per fact, a failed signal says why. */
export function powerRows(snapshot: PowerSnapshot): Array<[string, string]> {
    const rows: Array<[string, string]> = [];
    const s = snapshot.signals;
    if (s.battery?.ok) {
        const b = s.battery.value;
        rows.push(["Source", b.source]);
        if (b.battery) {
            rows.push(["Battery", `${b.battery.percent}% ${b.battery.state}`]);
            if (b.battery.state === "discharging") {
                rows.push(["To empty", formatMinutes(b.battery.minutesToEmpty)]);
            } else if (b.battery.state === "charging") {
                rows.push(["To full", formatMinutes(b.battery.minutesToFull)]);
            }
        } else {
            rows.push(["Battery", "none"]);
        }

        rows.push(["Wall", formatWatts(b.flow.wallWatts)]);
        rows.push(["System", formatWatts(b.flow.systemWatts)]);
        rows.push(["Battery W", formatWatts(b.flow.batteryWatts)]);
        if (b.adapter) {
            const name = b.adapter.name ? ` (${b.adapter.name})` : "";
            rows.push(["Adapter", `${formatWatts(b.adapter.ratedWatts)} rated${name}`]);
        }
    } else {
        rows.push(["Source", failed(s.battery)]);
    }

    if (s.lid?.ok) {
        const closed = s.lid.value.lidClosed;
        rows.push(["Lid", closed === null ? "no lid" : closed ? "closed" : "open"]);
    } else {
        rows.push(["Lid", failed(s.lid)]);
    }

    if (s.keepAwake?.ok) {
        const k = s.keepAwake.value;
        const system = [...new Set(k.owners.filter((owner) => owner.system).map((owner) => owner.name))];
        const apps = k.by.length > 0 ? `by ${k.by.join(", ")}` : "no app";
        const sys = system.length > 0 ? `; system: ${system.join(", ")}` : "";
        rows.push(["Keep awake", `${apps}${sys}`]);
    } else {
        rows.push(["Keep awake", failed(s.keepAwake)]);
    }

    if (s.powerMode?.ok) {
        rows.push(["Power mode", s.powerMode.value.mode ?? "unknown"]);
    } else {
        rows.push(["Power mode", failed(s.powerMode)]);
    }

    if (s.thermal?.ok) {
        const t = s.thermal.value;
        const limit = t.cpuSpeedLimit === null ? "" : ` (CPU limit ${t.cpuSpeedLimit}%)`;
        rows.push(["Thermal", `${t.nominal ? "nominal" : t.level}${limit}`]);
    } else {
        rows.push(["Thermal", failed(s.thermal)]);
    }

    if (s.presence?.ok) {
        const { idleSeconds, isAtLeast, locked } = s.presence.value;
        const last =
            idleSeconds === null
                ? "last input unknown"
                : `last input ${formatDuration(idleSeconds, "s", "hm-smart")} ago${isAtLeast ? " or earlier" : ""}`;
        rows.push(["In use", locked === true ? "no, the screen is locked" : last]);
    } else {
        rows.push(["In use", failed(s.presence)]);
    }

    return rows;
}

/** One monitor line: `20:15:03 battery 64% discharging · wall 0.0 W · system 8.2 W · lid open · …`. */
export function statusLine(snapshot: PowerSnapshot): string {
    const parts: string[] = [];
    const s = snapshot.signals;
    if (s.battery?.ok) {
        const b = s.battery.value;
        const pct = b.battery ? ` ${b.battery.percent}% ${b.battery.state}` : "";
        parts.push(`${b.source}${pct}`);
        parts.push(`wall ${formatWatts(b.flow.wallWatts)}`);
        parts.push(`system ${formatWatts(b.flow.systemWatts)}`);
        parts.push(`battery ${formatWatts(b.flow.batteryWatts)}`);
    } else {
        parts.push(`power ${failed(s.battery)}`);
    }

    if (s.lid?.ok && s.lid.value.lidClosed !== null) {
        parts.push(`lid ${s.lid.value.lidClosed ? "closed" : "open"}`);
    }

    if (s.keepAwake?.ok && s.keepAwake.value.by.length > 0) {
        parts.push(`awake by ${s.keepAwake.value.by.join(", ")}`);
    }

    if (s.powerMode?.ok && s.powerMode.value.mode !== null) {
        parts.push(`mode ${s.powerMode.value.mode}`);
    }

    if (s.thermal?.ok) {
        parts.push(`thermal ${s.thermal.value.nominal ? "nominal" : s.thermal.value.level}`);
    }

    return `${clockSeconds(snapshot.at)} ${parts.join(" · ")}`;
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

/** The gates the rules hold under this view's reading. */
export function heldGates(view: PowerView): PowerGateView[] {
    return view.gates.filter((gate) => !gate.verdict.run);
}

/** The words after "Saved." for a change: the gates held now, or that the reading failed (the change still stands). */
export function savedStatus(view: PowerView): string {
    const failure = wholeReadFailure(view.read);
    if (failure !== null) {
        return `Current power status unavailable (${failure}).`;
    }

    return `${heldGates(view).length} gates held right now.`;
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
