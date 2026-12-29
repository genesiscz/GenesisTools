import { cpus, loadavg } from "node:os";
import type { BatterySignal, SignalRead, ThermalSignal } from "@genesiscz/utils/macos/power";

/** Why the app's own work leaves this Mac alone now. What a person asked for never waits for any of it. */

/** On mains, or on a battery above so many percent. Null: on any power. */
export function batteryHold(battery: SignalRead<BatterySignal>, above: number | null): string | null {
    if (above === null) {
        return null;
    }

    // It reads again in a quarter of a minute, so a Mac that does not answer now costs nothing.
    if (!battery.ok) {
        return "It waits, because this Mac does not say how much power it has.";
    }

    const { source, battery: cells } = battery.value;

    if (source === "ac") {
        return null;
    }

    if (!cells) {
        return "It waits until this Mac has power again.";
    }

    return cells.percent > above
        ? null
        : `It waits for power: the battery is at ${cells.percent} %, and the app works by itself above ${above} %.`;
}

/** The programs that want to work, in percent of what this Mac can do at once. */
export const loadPercent = () => Math.round(((loadavg()[0] ?? 0) / Math.max(1, cpus().length)) * 100);

/** Its own work brings a Mac to about 100 percent, so the limit stands above that. Null: also on a busy one. */
export function busyHold(
    { load, thermal }: { load: number; thermal: SignalRead<ThermalSignal> | null },
    most: number | null
): string | null {
    if (most === null) {
        return null;
    }

    if (load > most) {
        return "It waits, because this Mac is busy with other work.";
    }

    return thermal?.ok && !thermal.value.nominal ? "It waits, because this Mac is hot." : null;
}
