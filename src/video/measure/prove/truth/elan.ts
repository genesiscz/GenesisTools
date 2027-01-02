import type { Span } from "@genesiscz/utils/video/measure/channel";

/** One note of a layer, on the clock of the film. */
export interface ElanNote extends Span {
    text: string;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
const plain = (text: string): string =>
    text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) => ENTITIES[name]).trim();
const attribute = (tag: string, name: string): string | null =>
    new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? null;

/** The layers of a file of ELAN, the program in which people mark films. A note on another note has the span of that one. */
export function elanLayers(file: string): Map<string, ElanNote[]> {
    const times = new Map(
        [...file.matchAll(/<TIME_SLOT\b[^>]*>/g)].map(([tag]) => [
            attribute(tag, "TIME_SLOT_ID"),
            Number(attribute(tag, "TIME_VALUE")) / 1000,
        ])
    );
    const spans = new Map<string | null, Span>();
    const read = [...file.matchAll(/<TIER\b([^>]*[^/>])>([\s\S]*?)<\/TIER>/g)].map(([, tier, body]) => ({
        layer: attribute(tier, "TIER_ID") ?? "",
        notes: [
            ...body.matchAll(
                /<(?:ALIGNABLE|REF)_ANNOTATION\b([^>]*)>\s*<ANNOTATION_VALUE>([\s\S]*?)<\/ANNOTATION_VALUE>/g
            ),
        ].map(([, tag, text]) => ({
            id: attribute(tag, "ANNOTATION_ID"),
            on: attribute(tag, "ANNOTATION_REF"),
            fromSec: times.get(attribute(tag, "TIME_SLOT_REF1")),
            toSec: times.get(attribute(tag, "TIME_SLOT_REF2")),
            text: plain(text),
        })),
    }));

    for (const { id, fromSec, toSec } of read.flatMap(({ notes }) => notes)) {
        if (fromSec !== undefined && toSec !== undefined) {
            spans.set(id, { fromSec, toSec });
        }
    }

    return new Map(
        read.map(({ layer, notes }) => [
            layer,
            notes.flatMap(({ id, on, text }) => {
                const span = spans.get(id) ?? spans.get(on);
                return span ? [{ ...span, text }] : [];
            }),
        ])
    );
}
