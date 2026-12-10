import { parseDuration } from "@genesiscz/utils/format";

/**
 * `--hours`: a number of hours ("72", "0.5") or a duration ("20m", "2h", "3d"). "20m" used to read as 20 hours, because
 * `parseInt` stops at the unit. The CLI and the hub server's inbox door read it the same way.
 */
export function windowHours(value: string | undefined, fallback: number): number {
    const text = value?.trim() ?? "";

    if (/^\d+(\.\d+)?$/.test(text)) {
        const hours = Number(text);
        return hours > 0 ? hours : fallback;
    }

    const ms = text ? parseDuration(text) : 0;
    return ms > 0 ? ms / 3_600_000 : fallback;
}
