import { logger } from "@genesiscz/utils/logger";

export type PowerSource = "ac" | "battery";

export interface PowerState {
    source: PowerSource;
    /** The internal battery's charge, 0 to 100; null on a Mac without a battery. */
    batteryPercent: number | null;
}

const PMSET_TIMEOUT_MS = 5_000;

/**
 * Reads `pmset -g batt`: "Now drawing from 'AC Power'" and " -InternalBattery-0 (id=…)\t18%; charging; …".
 * Null when the text names no power source.
 */
export function parsePmsetBatt(text: string): PowerState | null {
    const source = /drawing from '(AC|Battery) Power'/.exec(text);
    if (!source) {
        return null;
    }

    const percent = /InternalBattery-\d+[^\n]*?(\d{1,3})%;/.exec(text);
    return {
        source: source[1] === "AC" ? "ac" : "battery",
        batteryPercent: percent ? Number(percent[1]) : null,
    };
}

/** The Mac's power source and battery charge, or null when `pmset` fails, hangs or prints no source. */
export async function readPowerState(): Promise<PowerState | null> {
    if (process.platform !== "darwin") {
        return null;
    }

    const child = Bun.spawn(["/usr/bin/pmset", "-g", "batt"], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill(), PMSET_TIMEOUT_MS);
    try {
        const [stdout, stderr, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
        ]);
        const state = code === 0 ? parsePmsetBatt(stdout) : null;
        if (state === null) {
            logger.warn({ code, stdout, stderr }, "pmset -g batt named no power source");
        }

        return state;
    } finally {
        clearTimeout(timer);
    }
}
