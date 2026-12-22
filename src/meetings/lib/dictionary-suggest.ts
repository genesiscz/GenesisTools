import { type Correction, liveTeachings } from "@genesiscz/utils/meetings/corrections";
import { isPersonActor, type MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { DictionaryCandidate } from "@genesiscz/utils/meetings/sources";
import type { DictionaryEntry, ResolvedDictionary } from "@genesiscz/utils/transcribe/dictionary";
import { heardIn } from "@genesiscz/utils/transcribe/lines";
import { isEnglishWord } from "@genesiscz/utils/transcribe/terms";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";

/** A correction confirmed this many times becomes a suggestion. */
export const CORRECTION_REPEATS = 2;

export interface DictionarySuggestion {
    entry: DictionaryEntry;
    /** Why: the source's dictionary, or confirmed corrections. */
    from: string;
}

/** A lower-case word the English word list knows ("up", "app") is ordinary speech, not a term to teach. */
function ordinaryWord(phrase: string): boolean {
    return phrase === phrase.toLowerCase() && !/\s/.test(phrase) && isEnglishWord(phrase);
}

/**
 * Entries to propose for a dictionary level: a source row with a replacement as a `fix`, one without as a `term`,
 * and a correction confirmed at least twice as a `fix`. A value the dictionary already has, or one on the source's
 * ignore list, is left out.
 */
export function suggestDictionary(options: {
    dictionary: ResolvedDictionary;
    sourceId: string;
    sourceWords: DictionaryCandidate[];
    ignore: string[];
    corrections: Correction[];
    project?: string;
}): DictionarySuggestion[] {
    const taken = new Set([
        ...options.dictionary.entries.map((entry) => entry.value.toLowerCase()),
        ...options.ignore.map((value) => value.toLowerCase()),
    ]);
    const suggestions: DictionarySuggestion[] = [];
    const add = (entry: DictionaryEntry, from: string) => {
        const key = entry.value.toLowerCase();

        if (!taken.has(key)) {
            taken.add(key);
            suggestions.push({ entry, from });
        }
    };

    const repeats = new Map<string, { correction: Correction; count: number }>();
    for (const correction of liveTeachings(options.corrections, options.project)) {
        const key = `${correction.heard}\n${correction.fixed}`;
        const seen = repeats.get(key);
        repeats.set(key, { correction: seen?.correction ?? correction, count: (seen?.count ?? 0) + 1 });
    }

    for (const { correction, count } of repeats.values()) {
        if (count >= CORRECTION_REPEATS) {
            add({ type: "fix", value: correction.heard, substitution: correction.fixed }, `confirmed ${count} times`);
        }
    }

    for (const word of options.sourceWords) {
        if (word.replacement && word.replacement !== word.value) {
            add({ type: "fix", value: word.value, substitution: word.replacement }, options.sourceId);
        } else if (!ordinaryWord(word.value)) {
            add({ type: "term", value: word.replacement ?? word.value }, options.sourceId);
        }
    }

    return suggestions;
}

/** A spelling the project's ledger teaches that a meeting says, as suggest proposes it. */
export interface TaughtSpelling {
    heard: string;
    fixed: string;
    /** The meeting items that confirmed it. */
    confirmations: number;
    /** A person decided one of those items. */
    byPerson: boolean;
    /** The ledger also teaches another spelling of the heard words, or the way back. */
    contested: boolean;
}

/**
 * The fixes other meetings of this project taught whose old spelling this transcript holds. A spelling a person
 * rejected in a meeting of the project is left out. `records` is read only when the ledger has a hit.
 */
export function taughtSpellings(options: {
    corrections: readonly Correction[];
    project: string | undefined;
    meeting: string;
    transcript: readonly TranscriptEntry[];
    records: () => readonly MeetingRecord[];
}): TaughtSpelling[] {
    const { project, meeting, transcript } = options;

    if (!project) {
        return [];
    }

    const rows = liveTeachings(options.corrections, project).filter(
        (row) => row.meeting !== meeting && row.heard !== row.fixed
    );
    const said = rows.filter((row) =>
        transcript.some((entry) => heardIn(entry.text, row.heard).some((hit) => hit.text !== row.fixed))
    );

    if (said.length === 0) {
        return [];
    }

    const records = new Map(
        options
            .records()
            .filter((record) => record.project === project)
            .map((record) => [record.id, record])
    );
    const key = (heard: string, fixed: string) => `${heard.toLowerCase()}\n${fixed}`;
    const rejected = new Set(
        [...records.values()].flatMap((record) =>
            record.items.flatMap((item) =>
                item.kind === "term" &&
                item.status === "rejected" &&
                item.proposed &&
                isPersonActor(item.decision?.actor?.kind)
                    ? [key(item.heard, item.proposed)]
                    : []
            )
        )
    );
    const taught = new Map<string, TaughtSpelling>();

    for (const row of said) {
        const id = key(row.heard, row.fixed);

        if (rejected.has(id)) {
            continue;
        }

        const item = records.get(row.meeting)?.items.find((one) => one.id === row.item && one.kind === "term");
        const seen = taught.get(id);
        const heard = row.heard.toLowerCase();
        taught.set(id, {
            heard: seen?.heard ?? row.heard,
            fixed: row.fixed,
            confirmations: (seen?.confirmations ?? 0) + 1,
            byPerson: (seen?.byPerson ?? false) || isPersonActor(item?.decision?.actor?.kind),
            contested: rows.some(
                (other) =>
                    (other.heard.toLowerCase() === heard && other.fixed !== row.fixed) ||
                    (other.heard.toLowerCase() === row.fixed.toLowerCase() &&
                        other.fixed.toLowerCase() === heard &&
                        heard !== row.fixed.toLowerCase())
            ),
        });
    }

    // One proposal per heard spelling: the one a person gave, then the one confirmed most often.
    const best = new Map<string, TaughtSpelling>();
    for (const one of taught.values()) {
        const heard = one.heard.toLowerCase();
        const held = best.get(heard);

        if (
            !held ||
            Number(one.byPerson) - Number(held.byPerson) > 0 ||
            (one.byPerson === held.byPerson && one.confirmations > held.confirmations)
        ) {
            best.set(heard, one);
        }
    }

    return [...best.values()];
}
