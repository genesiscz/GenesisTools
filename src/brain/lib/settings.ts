/** ~/.genesis-tools/brain/config.json: the folder of the owner's notes, and what each source may be read for. */
import { type JsonDocument, jsonDocument } from "@genesiscz/utils/storage/locked-document";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import type { BrainSource, Reader, SourceId } from "./types";

const sourceSchema = z.looseObject({
    on: z.boolean().optional(),
    models: z.boolean().optional(),
    /** The owner's words behind the last change that opened something. */
    said: z.string().optional(),
});
const configSchema = z.looseObject({
    version: z.literal(1),
    /** Absolute. Absent: nobody set the notes up. */
    folder: z.string().optional(),
    sources: z.record(z.string(), sourceSchema).default({}),
});
export type BrainConfig = z.output<typeof configSchema>;

export function brainDocument(path = genesisToolsDir("brain", "config.json")): JsonDocument<BrainConfig> {
    return jsonDocument<BrainConfig>({
        path,
        empty: () => ({ version: 1, sources: {} }),
        decode: (raw) => configSchema.parse(raw),
        onUnreadable: "refuse",
        strictJson: true,
    });
}

export function accessOf(config: BrainConfig, id: SourceId, source: BrainSource): { on: boolean; models: boolean } {
    const own = Object.hasOwn(config.sources, id) ? config.sources[id] : undefined;
    return { on: own?.on ?? true, models: own?.models ?? source.models };
}

/** The one rule for every read of a source: it is on, and a model reads it only when the owner let it. */
export function closedTo(
    config: BrainConfig,
    id: SourceId,
    source: BrainSource,
    reader: Reader
): "off" | "withheld" | null {
    const { on, models } = accessOf(config, id, source);

    if (!on) {
        return "off";
    }

    return reader === "owner" || models ? null : "withheld";
}
