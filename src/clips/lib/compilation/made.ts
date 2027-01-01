import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { projectPathFor } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { clipDir } from "../paths";
import type { Made } from "../service/areas/compilation/protocol";
import { clipIdOf, masterOf, movieOf } from "./build";
import type { PartPlan } from "./parts";
import type { Compilation } from "./types";

const recordSchema = z.object({ stamp: z.string(), keys: z.array(z.string()) });
type FinishRecord = z.infer<typeof recordSchema>;

const exportPath = (id: string): string => join(clipDir(clipIdOf(id)), "exports", `${clipIdOf(id)}.mp4`);

/** Everything that the movie shows. The title, the text and the picture of the post are not in the movie. */
function stampOf({ entries, defaults, intro, end, music, loudness, format }: Compilation, keys: string[]): string {
    const shown = SafeJSON.stringify({ entries, defaults, intro, end, music, loudness, format, keys });
    return createHash("sha1").update(shown).digest("hex");
}

/** Written beside the finished file, after it. */
export function noteFinished(compilation: Compilation, plans: readonly PartPlan[]): void {
    const keys = plans.map(({ key }) => key);
    const record: FinishRecord = { stamp: stampOf(compilation, keys), keys };
    writeFileSync(`${exportPath(compilation.id)}.made.json`, SafeJSON.stringify(record));
}

function readRecord(path: string): FinishRecord | null {
    try {
        return recordSchema.parse(SafeJSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
        logger.debug({ error, path }, "[clips] no record of a finished video");
        return null;
    }
}

export function madeFrom({
    record,
    stamp,
    edited,
    builtKeys,
    clipKeys,
}: {
    /** Of the finished file, when there is one. */
    record: FinishRecord | null;
    stamp: string;
    /** Somebody changed the edit of the whole after the file was made. */
    edited: boolean;
    /** Of the last build; null: nothing was drawn. */
    builtKeys: string[] | null;
    clipKeys: string[];
}): Made {
    const reference = record?.keys ?? builtKeys;
    const changed = reference ? clipKeys.filter((key) => !reference.includes(key)).length : 0;

    if (record) {
        return { kind: record.stamp === stamp && !edited ? "finished" : "changed", changed };
    }

    return { kind: builtKeys ? "draft" : "none", changed };
}

export const hasFinished = (id: string): boolean => existsSync(exportPath(id));

export function madeOf(compilation: Compilation, plans: readonly { entry: { id: string }; key: string }[]): Made {
    const { id, entries } = compilation;
    const file = exportPath(id);
    const record = existsSync(file) ? readRecord(`${file}.made.json`) : null;
    const edit = projectPathFor(movieOf(id, "full"));
    const own = new Set(entries.map((entry) => entry.id));
    return madeFrom({
        record,
        stamp: stampOf(
            compilation,
            plans.map(({ key }) => key)
        ),
        edited: record !== null && existsSync(edit) && statSync(edit).mtimeMs > statSync(file).mtimeMs,
        builtKeys: masterOf(compilation)?.built.parts.map(({ key }) => key) ?? null,
        clipKeys: plans.filter(({ entry }) => own.has(entry.id)).map(({ key }) => key),
    });
}
