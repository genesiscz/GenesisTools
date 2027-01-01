import { networkInterfaces } from "node:os";
import { freeDiskSpace } from "@genesiscz/utils/fs/disk-usage";
import { logger } from "@genesiscz/utils/logger";
import { awayFromDesk, readDeskPresence } from "@genesiscz/utils/macos/desk-presence";
import { readBatterySignal, readThermalSignal } from "@genesiscz/utils/macos/power";
import { evaluateGate } from "@genesiscz/utils/power/gate";
import { heavyElsewhere } from "@genesiscz/utils/process/heavy-turn";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { type Auto, readAuto } from "../auto";
import { batteryHold, busyHold, loadPercent } from "./mac-limits";
import type { MacNow } from "./queue-rules";

export interface MacReader {
    read(): Promise<MacNow>;
    /** The next look reads anew: a person has just changed something. */
    forget(): void;
}

const POWER_GATE = "job.clips-heavy";

const minuteOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/** Inside the hours of automatic work, also when they go over midnight. */
export function isInHours(hours: Auto["hours"], now: Date): boolean {
    if (!hours) {
        return true;
    }

    const [from, to] = [minuteOf(hours.from), minuteOf(hours.to)];
    const at = now.getHours() * 60 + now.getMinutes();
    return from <= to ? at >= from && at < to : at >= from || at < to;
}

/** A Mac without any address outside of itself. A site that does not answer is no reason to say so. */
const isOffline = () =>
    !Object.values(networkInterfaces())
        .flat()
        .some((address) => address && !address.internal && !address.address.startsWith("fe80"));

/** The rules of this Mac (tools macos battery), and the limits of the clips for a Mac that has none. */
async function powerHolds({ batteryAbove, mostLoad }: Auto): Promise<Pick<MacNow, "power" | "battery" | "busy">> {
    const [verdict, battery, thermal] = await Promise.all([
        evaluateGate({ gate: POWER_GATE }),
        readBatterySignal(),
        mostLoad === null ? null : readThermalSignal(),
    ]);
    // He switched the rule for this work off, and that is his word about the battery too.
    const isOff = verdict.run && verdict.why.kind === "off";
    return {
        power: verdict.run ? null : `The power rule of this Mac holds it: ${verdict.hold.reasons.join(" and ")}.`,
        battery: isOff ? null : batteryHold(battery, batteryAbove),
        busy: busyHold({ load: loadPercent(), thermal }, mostLoad),
    };
}

/** What the rules of the queue compare with. Read only, about 60 ms. */
export async function readMacNow(now = new Date()): Promise<MacNow> {
    const auto = await readAuto();
    const [presence, holds] = await Promise.all([readDeskPresence(), powerHolds(auto)]);
    const isQuiet = isInHours(auto.hours, now) || awayFromDesk(presence, auto.awayMin, { unknown: "here" });
    const holder = heavyElsewhere();
    const facts: MacNow = {
        at: now.getTime(),
        isQuiet,
        paused: auto.paused,
        offline: isOffline(),
        ...holds,
        freeMb: Math.round(freeDiskSpace(genesisToolsDir()).available / 1e6),
        keepFreeMb: auto.keepFreeGb * 1000,
        program: holder ? `${holder.what}, then it is your turn.` : null,
    };
    logger.debug(facts, "[clips] the queue looks at this Mac");
    return facts;
}
