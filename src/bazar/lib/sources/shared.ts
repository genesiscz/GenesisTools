import { createHash } from "node:crypto";
import { SourceSchemaError } from "@app/bazar/lib/pipeline/define";
import { SafeJSON } from "@genesiscz/utils/json";
import { epochFromWallClockInZone, zoneOffsetMinutes } from "@genesiscz/utils/timezone";

const PRAGUE = "Europe/Prague";
/** The whole string is a wall-clock time with no zone; anything after the seconds (a zone, text) does not match. */
const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
/** A trailing zone: "Z", "+0100", "+01:00", or an RFC 822 name ("GMT", "UT", "CET"). */
const EXPLICIT_ZONE = /(?:\dZ|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC?|[ECMP][SD]T|CES?T))$/i;

export const JSON_HEADERS: Readonly<Record<string, string>> = { Accept: "application/json" };

export function sha256Hex(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

function pad(value: number): string {
    return String(value).padStart(2, "0");
}

/** An instant as Prague wall-clock time with its offset: "2026-11-30T22:01:28+01:00". */
export function pragueIso(epochMs: number): string {
    const offset = zoneOffsetMinutes(epochMs, PRAGUE);
    const local = new Date(epochMs + offset * 60_000);
    const sign = offset < 0 ? "-" : "+";
    const abs = Math.abs(offset);
    const date = `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`;
    const time = `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}`;
    return `${date}T${time}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/**
 * "2026-11-30 22:59:27" or "2026-11-30T22:01:28", read as Prague wall-clock time (the sources give no zone). A string
 * that states its own zone ("...Z", "...+01:00") goes to zonedToPragueIso, so the zone is never dropped; anything else
 * is null.
 */
export function pragueLocalToIso(text: string | null | undefined): string | null {
    const trimmed = text?.trim();
    const match = trimmed?.match(WALL_CLOCK);

    if (!match) {
        return zonedToPragueIso(trimmed);
    }

    const [, year, month, day, hour, minute, second] = match.map(Number);
    const epoch = epochFromWallClockInZone(year, month, day, hour, minute, PRAGUE) + (second || 0) * 1000;
    return Number.isNaN(epoch) ? null : pragueIso(epoch);
}

/**
 * A date string with its own zone ("Tue, 01 Dec 2026 01:28:54 +0100") as Prague ISO, or null. A string without a zone
 * is null: Date.parse would read it in the machine's zone, so the result would depend on the host.
 */
export function zonedToPragueIso(text: string | null | undefined): string | null {
    if (!text || !EXPLICIT_ZONE.test(text.trim())) {
        return null;
    }

    const epoch = Date.parse(text);
    return Number.isNaN(epoch) ? null : pragueIso(epoch);
}

/** A response body that must be JSON. Anything else means the source changed shape. */
export function parseJsonBody(body: string, source: string, what: string): unknown {
    try {
        return SafeJSON.parse(body, { strict: true });
    } catch (error) {
        throw new SourceSchemaError(
            source,
            `${what} is not JSON: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

export function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
