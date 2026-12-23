/** What is read back from a finished `finish.ts run` label. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { type LineResult, shownNames } from "./rehearsal";

/**
 * The result files of a label, only when the run finished and holds exactly the meetings it selected. A stopped run
 * leaves some of them, and their totals read like the whole set.
 */
export function finishedRunFiles(dir: string): string[] {
    const manifest = join(dir, "run.json");
    if (!existsSync(manifest)) {
        throw new Error(`${dir} has no run.json: the run did not finish, so run the label again`);
    }

    const { meetings } = SafeJSON.parse(readFileSync(manifest, "utf8"), { strict: true }) as { meetings: string[] };
    const expected = meetings.map((meeting) => `${meeting}.json`).sort();
    const held = readdirSync(dir)
        .filter((name) => name.endsWith(".json") && name !== "run.json")
        .sort();
    const missing = expected.filter((name) => !held.includes(name));
    const extra = held.filter((name) => !expected.includes(name));
    if (missing.length || extra.length) {
        throw new Error(
            `${dir} does not hold the meetings of its run.json (missing: ${missing.join(", ") || "none"}; ` +
                `not selected: ${extra.join(", ") || "none"}), so run the label again`
        );
    }

    return held;
}

/**
 * The people a line shows, in any of its pieces, a guess included. A source label counts only when it is a person of
 * the roster; every other name the finish shows counts, also a person nobody expected.
 */
export function peopleShown(
    line: LineResult | undefined,
    roster: readonly string[],
    canonical: (name: string) => string
): string[] {
    return shownNames(line).flatMap(({ name, source }) =>
        !source || roster.some((person) => sameName(canonical(person), canonical(name))) ? [name] : []
    );
}
