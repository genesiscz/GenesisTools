import { type BatterySignal, readBatterySignal } from "@genesiscz/utils/macos/power";
import { z } from "zod";
import { type Assumed, type DetectorAssume, definePowerDetector, PowerDetector, type StatusRow } from "../define";
import { formatMinutes, formatWatts } from "../words";

const shape = {
    source: z.enum(["ac", "battery", "ups"]).optional(),
    percent: z.number().min(0).max(100).optional(),
    adapterWatts: z.number().min(0).optional(),
    wallWatts: z.number().min(0).optional(),
    systemWatts: z.number().min(0).optional(),
};
const WATTS = /^\d+(\.\d+)?$/;

function lay(assume: Assumed<typeof shape>, real: BatterySignal | null): BatterySignal | null {
    const given = [assume.source, assume.percent, assume.adapterWatts, assume.wallWatts, assume.systemWatts];
    if (given.every((value) => value === undefined)) {
        return null;
    }

    const source = assume.source ?? real?.source ?? "ac";
    const percent = assume.percent ?? real?.battery?.percent ?? null;
    const onBattery = source === "battery";
    // A real reading on the other source says nothing about this one: its wall, battery watts and state are unknown.
    const sameSource = real?.source === source;
    const acState = sameSource ? (real?.battery?.state ?? "not-charging") : percent === 100 ? "charged" : "charging";
    return {
        source,
        battery:
            percent === null
                ? null
                : {
                      percent,
                      state: onBattery ? "discharging" : acState,
                      minutesToEmpty: real?.battery?.minutesToEmpty ?? null,
                      minutesToFull: real?.battery?.minutesToFull ?? null,
                      cycleCount: real?.battery?.cycleCount ?? null,
                  },
        adapter: onBattery
            ? null
            : {
                  ratedWatts: assume.adapterWatts ?? real?.adapter?.ratedWatts ?? null,
                  name: real?.adapter?.name ?? null,
              },
        flow: {
            wallWatts: assume.wallWatts ?? (onBattery ? 0 : sameSource ? (real?.flow.wallWatts ?? null) : null),
            systemWatts: assume.systemWatts ?? real?.flow.systemWatts ?? null,
            batteryWatts: onBattery
                ? Math.max(sameSource ? (real?.flow.batteryWatts ?? 0) : 0, 1)
                : sameSource
                  ? (real?.flow.batteryWatts ?? null)
                  : null,
        },
        reader: real?.reader ?? "ioreg",
    };
}

const watts = (value: string | undefined): number | null => (value && WATTS.test(value) ? Number(value) : null);

/** Where the power comes from, how full the battery is, and how many watts go where. */
class BatteryDetector extends PowerDetector<BatterySignal, typeof shape> {
    readonly label = "Source";
    readonly assume: DetectorAssume<BatterySignal, typeof shape> = {
        shape,
        words: [
            { help: "ac", parse: (word, value) => (word === "ac" && value === undefined ? { source: "ac" } : null) },
            {
                help: "battery",
                parse: (word, value) => (word === "battery" && value === undefined ? { source: "battery" } : null),
            },
            { help: "ups", parse: (word, value) => (word === "ups" && value === undefined ? { source: "ups" } : null) },
            {
                help: "<percent>",
                parse: (word, value) =>
                    value === undefined && /^\d+%?$/.test(word) ? { percent: Number(word.replace("%", "")) } : null,
            },
            {
                help: "adapter=<W>",
                parse(word, value) {
                    const adapterWatts = word === "adapter" ? watts(value) : null;
                    return adapterWatts === null ? null : { adapterWatts };
                },
            },
            {
                help: "wall=<W>",
                parse(word, value) {
                    const wallWatts = word === "wall" ? watts(value) : null;
                    return wallWatts === null ? null : { wallWatts };
                },
            },
            {
                help: "system=<W>",
                parse(word, value) {
                    const systemWatts = word === "system" ? watts(value) : null;
                    return systemWatts === null ? null : { systemWatts };
                },
            },
        ],
        lay,
    };

    read() {
        return readBatterySignal();
    }

    rows({ source, battery, flow, adapter }: BatterySignal): StatusRow[] {
        const rows: StatusRow[] = [["Source", source]];
        if (battery) {
            rows.push(["Battery", `${battery.percent}% ${battery.state}`]);
            if (battery.state === "discharging") {
                rows.push(["To empty", formatMinutes(battery.minutesToEmpty)]);
            } else if (battery.state === "charging") {
                rows.push(["To full", formatMinutes(battery.minutesToFull)]);
            }
        } else {
            rows.push(["Battery", "none"]);
        }

        rows.push(["Wall", formatWatts(flow.wallWatts)]);
        rows.push(["System", formatWatts(flow.systemWatts)]);
        rows.push(["Battery W", formatWatts(flow.batteryWatts)]);
        if (adapter) {
            const name = adapter.name ? ` (${adapter.name})` : "";
            rows.push(["Adapter", `${formatWatts(adapter.ratedWatts)} rated${name}`]);
        }

        return rows;
    }

    override short({ source, battery, flow }: BatterySignal): string {
        const charge = battery ? ` ${battery.percent}% ${battery.state}` : "";
        return [
            `${source}${charge}`,
            `wall ${formatWatts(flow.wallWatts)}`,
            `system ${formatWatts(flow.systemWatts)}`,
            `battery ${formatWatts(flow.batteryWatts)}`,
        ].join(" · ");
    }
}

export const battery = definePowerDetector("battery", new BatteryDetector());
