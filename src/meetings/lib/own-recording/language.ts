import type { EvidenceSegment } from "@genesiscz/utils/transcribe/evidence";

/**
 * In which language our own recording is written down when no setting names one. A speech model that must write another
 * language than the one it hears invents words or leaves them out. What it hears in one place is sometimes wrong: of 126
 * clips of eight real Czech and Slovak recordings nine sounded English to it (2026-12-26), one of them clearly. So
 * several places of a side decide. It does tell Czech from Slovak: both voices that it heard as Slovak are Slovak by
 * the spelling in the transcript of another source.
 */
type Side = EvidenceSegment["channel"];
/** How probable each language is in one stretch of speech. */
export type LanguageShares = Readonly<Record<string, number>>;
export interface HeardLanguage {
    side: Side;
    shares: LanguageShares;
}

/**
 * A shorter stretch says too little about its language. One stretch is mostly one person, and a clip of 28 seconds can
 * hold two languages: the model then names one of them, and drops what is said in the other.
 */
const STRETCH_SEC = 5;
/** So many stretches of a side are asked, spread over the recording. */
const STRETCHES = 6;
/** A stretch is clearly in a language from this share on. */
const CLEAR_SHARE = 0.8;

/** The likeliest language of a stretch. Undefined when this Mac has no model that can tell. */
function topOf(shares: LanguageShares): string | undefined {
    return Object.entries(shares).sort((a, b) => b[1] - a[1])[0]?.[0];
}

/**
 * The languages that are clearly spoken in these stretches: in one of two, else in two of them and in every fifth. The
 * usual one is among them as soon as a single stretch sounds most like it, because that costs nothing but a look at each
 * stretch.
 */
function spokenIn(heard: readonly HeardLanguage[], usual: string): string[] {
    const tops = heard.map(({ shares }) => ({ shares, top: topOf(shares) }));
    const clear = tops.flatMap(({ shares, top }) => (top && shares[top]! >= CLEAR_SHARE ? [top] : []));
    const least = heard.length < 3 ? 1 : Math.max(2, heard.length / 5);
    const spoken = [...new Set(clear)].filter((language) => clear.filter((one) => one === language).length >= least);
    return spoken.length > 0 && !spoken.includes(usual) && tops.some(({ top }) => top === usual)
        ? [...spoken, usual]
        : spoken;
}

/**
 * The languages of each side: one, or several when the side really mixes them, and then each stretch takes its own of
 * these (`inLanguages`). A side that shows none takes those of the whole recording, else `usual`, the language of the
 * meetings.
 */
export function languagesOfSides(heard: readonly HeardLanguage[], usual: string): Record<Side, readonly string[]> {
    const of = (side: Side) =>
        [heard.filter((one) => one.side === side), heard]
            .map((some) => spokenIn(some, usual))
            .find((languages) => languages.length > 0) ?? [usual];
    return { mic: of("mic"), system: of("system") };
}

/** The language of one stretch of a side that mixes `languages`: the one it shows clearly, else the usual one. */
export function languageOfStretch(shares: LanguageShares, languages: readonly string[], usual: string): string {
    const ranked = languages.toSorted((a, b) => (shares[b] ?? 0) - (shares[a] ?? 0));
    const best = ranked[0] ?? usual;
    return (shares[best] ?? 0) < CLEAR_SHARE && languages.includes(usual) ? usual : best;
}

const lengthOf = ({ startSec, endSec }: EvidenceSegment) => endSec - startSec;

/** The stretches that say which language a side speaks: the longest one of each part of the recording. */
export function languageSamples(segments: readonly EvidenceSegment[]): EvidenceSegment[] {
    return (["mic", "system"] as const).flatMap((side) => {
        const long = segments.filter((segment) => segment.channel === side && lengthOf(segment) >= STRETCH_SEC);
        const parts = Math.min(STRETCHES, long.length);
        return Array.from({ length: parts }, (_, index) => {
            const part = long.slice(
                Math.floor((index * long.length) / parts),
                Math.floor(((index + 1) * long.length) / parts)
            );
            return part.reduce((best, one) => (lengthOf(one) > lengthOf(best) ? one : best));
        });
    });
}

/**
 * The speech of a side that mixes languages, cut where the language changes. A short stretch is in the language of the
 * long one that is nearest to it.
 */
export async function inLanguages(options: {
    /** Of one side, in time order. */
    segments: readonly EvidenceSegment[];
    languages: readonly string[];
    usual: string;
    hear: (segment: EvidenceSegment) => Promise<LanguageShares>;
}): Promise<Array<{ language: string; segments: EvidenceSegment[] }>> {
    const { segments, languages, usual, hear } = options;
    const known: Array<{ segment: EvidenceSegment; language: string }> = [];

    for (const segment of segments) {
        if (lengthOf(segment) >= STRETCH_SEC) {
            known.push({ segment, language: languageOfStretch(await hear(segment), languages, usual) });
        }
    }

    const gap = (a: EvidenceSegment, b: EvidenceSegment) => Math.max(a.startSec - b.endSec, b.startSec - a.endSec);
    const runs: Array<{ language: string; segments: EvidenceSegment[] }> = [];
    // A side with no long stretch still speaks one of its own languages.
    const unheard = languages.includes(usual) ? usual : (languages[0] ?? usual);

    for (const segment of segments) {
        const nearest = known.toSorted((a, b) => gap(a.segment, segment) - gap(b.segment, segment))[0];
        const language = nearest?.language ?? unheard;
        const last = runs.at(-1);

        if (last?.language === language) {
            last.segments.push(segment);
        } else {
            runs.push({ language, segments: [segment] });
        }
    }

    return runs;
}
