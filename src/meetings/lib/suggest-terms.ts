import { basename, extname } from "node:path";
import { isJsonObject } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { DictionaryCandidate, SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { DEFAULT_FUZZY, fuzzyMatches, type ResolvedDictionary } from "@genesiscz/utils/transcribe/dictionary";
import {
    docIdentifiers,
    docLines,
    findReadAloud,
    findSpokenIdentifiers,
    restatesSpokenWords,
} from "@genesiscz/utils/transcribe/doc-match";
import type { WordCheck } from "@genesiscz/utils/transcribe/languages/word-check";
import { heardIn } from "@genesiscz/utils/transcribe/lines";
import {
    acronymStem,
    allowsFuzzyTerm,
    findSuspectTerms,
    findUnknownWords,
    isEnglishWord,
    keepsHeardWords,
    type RawTermEvidence,
    rawTermEvidence,
    scopedVocabulary,
    termsFromText,
    transcriptWords,
    type VocabTerm,
} from "@genesiscz/utils/transcribe/terms";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { contextEntryText } from "./context-file";
import { CORRECTION_REPEATS, type TaughtSpelling } from "./dictionary-suggest";
import { automated } from "./engine/evidence/automated";
import { ASKED_AFRESH } from "./engine/review/ClosedQuestions";
import type { NewItem } from "./new-item";
import { DEFAULT_WORD_MIN_OCCURRENCES, heardTimes, isCodeName } from "./questions";

const { log } = logger.scoped("meetings-suggest");

/** Prefixes a Czech verb or adjective puts before its stem ("na|mokovat", "ne|mokovaný"), folded. */
const CZECH_PREFIXES = ["pre", "roz", "pri", "na", "ne", "za", "vy"] as const;
/** How many letters of the stem name a word family. */
const FAMILY_LETTERS = 4;
/** Czech endings that make a verb, an adjective or a person of an English root ("mok|ovat", "backend|isti"), folded. */
const CZECH_DERIVATIONS = [
    "ovanejch",
    "ovanejm",
    "ovanyma",
    "ovanych",
    "ovanym",
    "ovanou",
    "ovany",
    "ovana",
    "ovane",
    "ovani",
    "ovat",
    "ujete",
    "ujeme",
    "ujem",
    "ujou",
    "uje",
    "istum",
    "istou",
    "isti",
    "ista",
    "istu",
    "acky",
    "ackem",
    "ak",
    "aci",
] as const;

function folded(word: string): string {
    return word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * The family of a word: the first letters of its stem after one Czech prefix. The inflected forms of one word share
 * it ("mokovaný", "mokovanejm", "namokovat", "nemokovaný": `moko`), and a mishearing seldom comes in several forms.
 */
export function wordFamily(word: string): string {
    const plain = folded(word);
    const prefix = CZECH_PREFIXES.find(
        (one) => plain.startsWith(one) && plain.length - one.length >= FAMILY_LETTERS + 1
    );
    return plain.slice(prefix?.length ?? 0, (prefix?.length ?? 0) + FAMILY_LETTERS);
}

/** The English words a Czech-made word may be built on: "mok" is "mock", "komponent" is "component". */
function englishRoots(word: string): string[] {
    const plain = folded(word);
    const prefix = CZECH_PREFIXES.find((one) => plain.startsWith(one) && plain.length - one.length >= 6);
    const stem = plain.slice(prefix?.length ?? 0);
    const ending = CZECH_DERIVATIONS.find((one) => stem.endsWith(one) && stem.length - one.length >= 3);

    if (!ending) {
        return [];
    }

    const root = stem.slice(0, stem.length - ending.length);
    return [root, `${root}e`, root.replace(/k$/, "ck"), root.replace(/^k/, "c"), root.replace(/k/g, "c")];
}

/**
 * The unknown words a person said on purpose: the forms of one word family heard in two or more forms (a mishearing
 * seldom repeats in another inflection), and a Czech form of a known English word ("mokovat", "testovat"). These are
 * slang or a new term, not a mistake, so they get no item and no question (MC3, 2026-11-06: the latest meeting had 40
 * such items at 30 %, and 8 of its 12 questions asked about them).
 */
export function spokenOnPurpose(words: string[], known: (word: string, stemOf?: string) => boolean): Set<string> {
    const families = new Map<string, Set<string>>();

    for (const word of words) {
        const forms = families.get(wordFamily(word)) ?? new Set<string>();
        forms.add(word.toLowerCase());
        families.set(wordFamily(word), forms);
    }

    return new Set(
        words
            .filter(
                (word) =>
                    (families.get(wordFamily(word))?.size ?? 0) >= 2 ||
                    englishRoots(word).some((root) => root.length >= 3 && known(root, word))
            )
            .map((word) => word.toLowerCase())
    );
}

/** A word (or an English root) the language knows: English, or what the word check does not call unknown. */
export function knownWord(wordCheck: WordCheck | undefined): (word: string, stemOf?: string) => boolean {
    return (word, stemOf) =>
        isEnglishWord(word) || (wordCheck !== undefined && wordCheck.verdict(word, { stemOf }).class !== "unknown");
}

/**
 * A candidate at the configured cutoff (80% by default) can keep an unknown word even when its family is said on
 * purpose. Ordinary words require a meeting-sourced candidate. An acronym can use a candidate from any source.
 */
function strongMeetingCandidate(heard: string, evidence: unknown, threshold: number): boolean {
    if (
        !isJsonObject(evidence) ||
        !Array.isArray(evidence.candidateSources) ||
        !Array.isArray(evidence.candidateScores)
    ) {
        return false;
    }

    const scores = evidence.candidateScores;
    return evidence.candidateSources.some(
        (source) =>
            isJsonObject(source) &&
            (source.source === "meeting" || acronymStem(heard)) &&
            scores.some(
                (score) =>
                    isJsonObject(score) &&
                    score.term === source.term &&
                    typeof score.confidence === "number" &&
                    score.confidence >= threshold
            )
    );
}

/**
 * An unknown word that nobody can act on: heard once, no proposal, and no code name. No question asks about it
 * (`draftQuestion`, `wordQuestions`), and a person who meets it in a list has nothing to confirm. `evidence --raw` still
 * lists every unknown word with its weak candidates, for the agent that reads the transcript. With
 * `global.suggest.words.minOccurrences` at 1 such a word is asked, so it keeps its item.
 */
function lonelyWord(heard: string, occurrences: number, minOccurrences = DEFAULT_WORD_MIN_OCCURRENCES): boolean {
    return occurrences < Math.min(2, minOccurrences) && !isCodeName(heard);
}

/** The words the dictionary settles: kept, fixed as one word, or a term's spoken form; lower case. */
export function dictionaryKeeps(dictionary: Pick<ResolvedDictionary, "entries">): Set<string> {
    return new Set(
        dictionary.entries.flatMap((entry) => {
            if (entry.type === "keep") {
                return [entry.value.toLowerCase()];
            }

            if (entry.type === "fix") {
                return entry.value.toLowerCase().split(/\s+/).length === 1 ? [entry.value.toLowerCase()] : [];
            }

            return entry.type === "term" ? (entry.spoken ?? []).map((form) => form.toLowerCase()) : [];
        })
    );
}

/** A word, or a code name with its joints ("rezervine.io", "zorb-fe"), as the restart rule reads the transcript. */
const TOKEN = /[\p{L}\p{N}]+(?:[.\-_][\p{L}\p{N}]+)*/gu;
/** A cut word shorter than this is too short to say which word it starts. */
const RESTART_MIN = 4;

/**
 * The words a speaker cut off and said again in full right after ("draftovac, draftování", "Je to rezer. rezervine.io"),
 * lower case: every time the word is heard, the next word is longer and starts with all of it but its last letter.
 * The transcript holds the full form, so the cut one is no mishearing to ask about.
 */
export function restartedWords(entries: TranscriptEntry[]): Set<string> {
    const tokens = entries.flatMap((entry) => entry.text.match(TOKEN) ?? []);
    const seen = new Map<string, { heard: number; restarted: number }>();

    for (const [at, token] of tokens.entries()) {
        const word = folded(token);
        const next = folded(tokens[at + 1] ?? "");
        const tally = seen.get(token.toLowerCase()) ?? { heard: 0, restarted: 0 };
        tally.heard++;

        if (word.length >= RESTART_MIN && next.length > word.length && next.startsWith(word.slice(0, -1))) {
            tally.restarted++;
        }

        seen.set(token.toLowerCase(), tally);
    }

    return new Set([...seen].filter(([, tally]) => tally.restarted === tally.heard).map(([word]) => word));
}

/** A word of a multi-word term shorter than this ("of", "UI") says nothing about the spelling of a name. */
const TERM_WORD_MIN = 3;

/** The words of the vocabulary's multi-word terms, lower case: "Wispr" of "Wispr Flow" is spelled as a term spells it. */
export function termWords(vocab: VocabTerm[]): Set<string> {
    return new Set(
        vocab.flatMap((term) => {
            const words = term.term.toLowerCase().split(/\s+/u);
            return words.length > 1 ? words.filter((word) => word.length >= TERM_WORD_MIN) : [];
        })
    );
}

/** A word no dictionary layer knows and no term matches: probably misheard, but into what is open. */
const UNKNOWN_WORD_CONFIDENCE = 0.3;
/** A taught fix a person gave, or two meetings confirmed: applied where a sure term is. */
const TAUGHT_SURE_CONFIDENCE = 0.95;
/** A taught fix confirmed once: proposed, under the default `terms.applyAbove`. */
const TAUGHT_ONCE_CONFIDENCE = 0.65;

export interface TermSources {
    meeting: SourceMeeting;
    record: MeetingRecord;
    /** How a quote names its source (`languages.<global.language>.render`): "(čte z WikiProposals, ř. 33)". */
    sourceLabels?: { readAloudLabel: string; lineLabel: string };
    dictionary: ResolvedDictionary;
    sourceWords: DictionaryCandidate[];
    /** The fixes the project's ledger teaches that this transcript says (`taughtSpellings`). */
    taught?: TaughtSpelling[];
    /** `global.suggest.restatedIdentifiers`: `skip` (the default) adds no meaning a plain code name only restates. */
    restatedIdentifiers?: "skip" | "mark";
    /** `documentTerms` of these sources, from a caller that plans them more than once: no threshold changes it. */
    documentTerms?: readonly NewItem[];
}

/** The text of each context file and note of a meeting, with a short name for a quote's source. */
function contextDocuments(record: MeetingRecord): { name: string; text: string }[] {
    return record.context.flatMap((entry) => {
        if (entry.kind === "note") {
            return [{ name: entry.title ?? entry.id, text: entry.ref }];
        }

        const file = entry.kind === "file" ? contextEntryText(entry, record) : undefined;
        return file ? [{ name: entry.title ?? basename(entry.ref, extname(entry.ref)), text: file.text }] : [];
    });
}

/**
 * The passages read aloud from a context document (a quote of its line) and the spoken paths and identifiers (a
 * meaning after the words). An identifier inside a quoted passage is left to the quote.
 */
function documentItems(options: TermSources, docs: ReturnType<typeof contextDocuments>): NewItem[] {
    if (docs.length === 0) {
        return [];
    }

    const entries = options.meeting.transcript;
    const labels = options.sourceLabels ?? { readAloudLabel: "čte z", lineLabel: "ř." };
    const quotes = findReadAloud({ entries, lines: docs.flatMap((doc) => docLines(doc.name, doc.text)) });
    const spoken = findSpokenIdentifiers({ entries, identifiers: docs.flatMap((doc) => docIdentifiers(doc.text)) });
    const inQuote = (entry: number, start: number, end: number) =>
        quotes.some((quote) => quote.entry === entry && quote.start < end && start < quote.end);
    const atSec = (entry: number) => entries[entry]?.startSec;

    return [
        ...quotes.flatMap((quote): NewItem[] => {
            const at = atSec(quote.entry);
            return at === undefined
                ? []
                : [
                      {
                          kind: "term",
                          status: "suggested",
                          heard: quote.heard,
                          atSec: at,
                          quote: {
                              text: quote.text,
                              source: `${labels.readAloudLabel} ${quote.doc}, ${labels.lineLabel} ${quote.line}`,
                          },
                          confidence: Math.min(0.95, quote.score),
                          rules: [MeetingRule.ReadAloud],
                          evidence: {
                              doc: quote.doc,
                              line: quote.line,
                              shared: quote.shared,
                              transcriptLine: quote.entry,
                          },
                      },
                  ];
        }),
        ...spoken.flatMap((match): NewItem[] => {
            const at = atSec(match.entry);
            const restated =
                options.restatedIdentifiers !== "mark" && restatesSpokenWords(match.heard, match.identifier);
            return at === undefined || restated || inQuote(match.entry, match.start, match.end)
                ? []
                : [
                      {
                          kind: "term",
                          status: "suggested",
                          heard: match.heard,
                          atSec: at,
                          meaning: match.identifier,
                          confidence: Math.min(0.9, 0.5 + 0.1 * match.matched),
                          rules: [MeetingRule.SpokenIdentifier],
                          evidence: { matched: match.matched, of: match.score, transcriptLine: match.entry },
                      },
                  ];
        }),
    ];
}

/** What the documents of the meeting propose for its transcript. */
export function documentTerms(options: TermSources): NewItem[] {
    return documentItems(options, contextDocuments(options.record));
}

/** The terms a meeting's transcript should contain: glossary, source dictionary, own dictionary, names, context. */
function termVocabulary(options: TermSources, docs: ReturnType<typeof contextDocuments>): VocabTerm[] {
    const { record, dictionary } = options;
    const dictionaryTerms = dictionary.entries.flatMap((entry) => {
        if (entry.type === "term") {
            return [{ term: entry.value, source: "dictionary" }];
        }

        return entry.type === "fix" ? [{ term: entry.substitution, source: "dictionary" }] : [];
    });

    return scopedVocabulary({
        dictionary: dictionaryTerms,
        context: docs.flatMap((doc) => termsFromText(doc.text, "context")),
        user: options.sourceWords.map((word) => ({ term: word.replacement ?? word.value, source: "source" })),
        people: record.participants.flatMap((person) => [person.name, ...person.name.split(/\s+/)]),
    });
}

function proposalVocabulary(options: TermSources, docs: ReturnType<typeof contextDocuments>) {
    if (!options.sourceWords.length) {
        return termVocabulary(options, docs);
    }
    const entries = [...options.meeting.transcript, { speaker: "", text: options.meeting.title }];
    const observed = new Set(Array.from(transcriptWords(entries), (word) => word.toLowerCase()));
    const sourceWords = options.sourceWords.filter((word) => {
        const spelling = (word.replacement ?? word.value).toLowerCase().trim();
        if (observed.has(spelling)) {
            return true;
        }
        const phrase = spelling.split(/\s+/u);
        return phrase.length > 1 && phrase.some((part) => part.length >= 4 && observed.has(part));
    });
    return termVocabulary({ ...options, sourceWords }, docs);
}

/** The term part of `evidence --raw`: include provider-wide alternatives for inspection, before promotion filters. */
export function rawTerms(
    options: TermSources & { wordCheck?: WordCheck; unavailable?: string }
): RawTermEvidence & { documents: DocumentEvidence } {
    const docs = contextDocuments(options.record);
    return {
        ...rawTermEvidence({
            entries: options.meeting.transcript,
            vocab: termVocabulary(options, docs),
            context: termsFromText(options.meeting.title, "title"),
            wordCheck: options.wordCheck,
            unavailable: options.unavailable,
        }),
        documents: documentEvidence(options, docs),
    };
}

/** The candidates the document rules see, as facts for an agent: where a line is read aloud, where an identifier is said. */
export interface DocumentEvidence {
    readAloud: Array<{ atSec?: number; heard: string; doc: string; line: number; text: string; score: number }>;
    identifiers: Array<{ atSec?: number; heard: string; identifier: string; matched: number }>;
}

function documentEvidence(options: TermSources, docs: ReturnType<typeof contextDocuments>): DocumentEvidence {
    const entries = options.meeting.transcript;

    return {
        readAloud: findReadAloud({ entries, lines: docs.flatMap((doc) => docLines(doc.name, doc.text)) }).map(
            (match) => ({
                atSec: entries[match.entry]?.startSec,
                heard: match.heard,
                doc: match.doc,
                line: match.line,
                text: match.text,
                score: match.score,
            })
        ),
        identifiers: findSpokenIdentifiers({
            entries,
            identifiers: docs.flatMap((doc) => docIdentifiers(doc.text)),
        }).map((match) => ({
            atSec: entries[match.entry]?.startSec,
            heard: match.heard,
            identifier: match.identifier,
            matched: match.matched,
        })),
    };
}

const spokenOnPurposeRetirement = (heard: string) => `"${heard}" is said on purpose (a word family or an English root)`;
/** `evidence.retired` of a term item of an earlier run that this run, with its rules and dictionaries, does not make. */
const staleTermRetirement = "a later run does not propose this term";
const settledQuestionRetirement = "every item it decides is settled";

/** Reopen only automatic spoken-on-purpose retirements whose saved evidence reaches the current cutoff. */
export function restoreThresholdRetirements(options: {
    record: MeetingRecord;
    dictionary: Pick<ResolvedDictionary, "entries">;
    unknownCandidate: number;
}): void {
    const { record, dictionary, unknownCandidate } = options;
    const keep = dictionaryKeeps(dictionary);
    const keptFamilies = new Set([...keep].map(wordFamily));
    const restored = new Set<string>();
    const reconsiderable = (item: MeetingItem) =>
        item.status === "rejected" &&
        !item.decision &&
        !item.rules.includes(MeetingRule.User) &&
        !item.rules.includes(MeetingRule.Agent);
    const reopen = (item: MeetingItem) => {
        item.status = "suggested";
        delete item.decidedAt;
        delete item.evidence?.retired;
    };
    for (const item of record.items) {
        if (
            item.kind === "term" &&
            reconsiderable(item) &&
            item.rules.includes(MeetingRule.UnknownWord) &&
            item.evidence?.retired === spokenOnPurposeRetirement(item.heard) &&
            !keptFamilies.has(wordFamily(item.heard)) &&
            !keep.has(item.heard.toLowerCase()) &&
            strongMeetingCandidate(item.heard, item.evidence, unknownCandidate)
        ) {
            reopen(item);
            restored.add(item.id);
        }
    }
    for (const item of record.items) {
        if (
            item.kind === "question" &&
            reconsiderable(item) &&
            item.evidence?.retired === settledQuestionRetirement &&
            item.decides.length > 0 &&
            item.decides.every((id) => restored.has(id))
        ) {
            reopen(item);
        }
    }
}

/**
 * The suggested term items a dictionary entry or the slang rule now settles, and the open questions that decide only
 * those: a later `suggest` retires them (MC5: a `keep` entry added after a run still left its word asked).
 */
export function settledTermItems(options: {
    record: MeetingRecord;
    dictionary: Pick<ResolvedDictionary, "entries">;
    known?: (word: string, stemOf?: string) => boolean;
    /** A form heard this often is asked in the group `words`, never retired as said on purpose (default 2). */
    minOccurrences?: number;
    unknownCandidate?: number;
}): Map<string, string> {
    const { record } = options;
    const keep = dictionaryKeeps(options.dictionary);
    const keptFamilies = new Set([...keep].map(wordFamily));
    const terms = record.items.filter(
        (item): item is Extract<MeetingItem, { kind: "term" }> => item.kind === "term" && item.status === "suggested"
    );
    const unknownWords = terms.filter((item) => item.rules.includes(MeetingRule.UnknownWord)).map((item) => item.heard);
    const onPurpose = spokenOnPurpose(unknownWords, options.known ?? isEnglishWord);
    const settled = new Map<string, string>();

    for (const item of terms) {
        const heard = item.heard.toLowerCase();

        if (keep.has(heard)) {
            settled.set(item.id, `the dictionary settles "${item.heard}"`);
        } else if (item.rules.includes(MeetingRule.UnknownWord) && keptFamilies.has(wordFamily(item.heard))) {
            settled.set(item.id, `the dictionary keeps a form of "${item.heard}"`);
        } else if (
            item.rules.includes(MeetingRule.UnknownWord) &&
            onPurpose.has(heard) &&
            heardTimes(item) < (options.minOccurrences ?? DEFAULT_WORD_MIN_OCCURRENCES) &&
            !strongMeetingCandidate(item.heard, item.evidence, options.unknownCandidate ?? 0.8)
        ) {
            settled.set(item.id, spokenOnPurposeRetirement(item.heard));
        }
    }

    for (const item of record.items) {
        if (
            item.kind === "question" &&
            item.status === "suggested" &&
            item.decides.length > 0 &&
            item.decides.every((id) => settled.has(id))
        ) {
            settled.set(item.id, settledQuestionRetirement);
        }
    }

    return settled;
}

/** The rules that read the transcript's words alone: a run with the word check on makes their items afresh. */
const WORD_RULES: ReadonlySet<string> = new Set([
    MeetingRule.PhoneticTerm,
    MeetingRule.DictionaryFuzzy,
    MeetingRule.UnknownWord,
    MeetingRule.FixedBefore,
    MeetingRule.SummaryName,
]);

/** Whether the source's own dictionary gave the proposal: a phonetic item says it, an unknown word by its candidates. */
function proposedBySource(item: Extract<MeetingItem, { kind: "term" }>): boolean {
    const candidates = item.evidence?.candidateSources;
    return (
        item.evidence?.source === "source" ||
        (Array.isArray(candidates) &&
            candidates.some(
                (candidate) =>
                    isJsonObject(candidate) && candidate.term === item.proposed && candidate.source === "source"
            ))
    );
}

/**
 * Brings the open term items of earlier runs in line with what this run proposes, as a run does for its own questions
 * (ADR 0131, 0134). An item this run does not make closes, with the open questions that decide only such items. An
 * unknown word that has a proposal now takes it and keeps its id. An item that a run closed this way opens again when
 * this run makes it. An item that a person or an agent wrote or decided stays as it is.
 */
export function refreshTermItems(options: {
    items: MeetingItem[];
    proposed: readonly NewItem[];
    /** Whether the source's own dictionary could be read: without it, its proposals say nothing about older ones. */
    sourceWords: boolean;
    now: string;
}): void {
    const { items, proposed, now } = options;
    const keyOf = (item: { heard: string; proposed?: string }) => `${item.heard.toLowerCase()}\n${item.proposed ?? ""}`;
    const terms = proposed.flatMap((item) => (item.kind === "term" ? [item] : []));
    const made = new Set(terms.map(keyOf));
    const unknown = new Map(
        terms.flatMap((item) =>
            item.rules.includes(MeetingRule.UnknownWord) ? [[item.heard.toLowerCase(), item] as const] : []
        )
    );
    const changed = new Set<string>();

    for (const item of items) {
        if (item.kind !== "term" || item.decision || !item.rules.every((rule) => WORD_RULES.has(rule))) {
            continue;
        }

        const fresh = item.rules.includes(MeetingRule.UnknownWord) ? unknown.get(item.heard.toLowerCase()) : undefined;
        const closed = item.status === "rejected" && item.evidence?.retired === staleTermRetirement;

        if (closed && (fresh || made.has(keyOf(item)))) {
            item.status = "suggested";
            delete item.decidedAt;
            delete item.evidence?.retired;
        }

        if (item.status !== "suggested") {
            continue;
        }

        const heldBySource = !options.sourceWords && proposedBySource(item);

        if (fresh && fresh.proposed !== item.proposed && !heldBySource) {
            if (fresh.proposed) {
                item.proposed = fresh.proposed;
            } else {
                delete item.proposed;
            }

            item.confidence = fresh.confidence;
            item.evidence = fresh.evidence;
            changed.add(item.id);
        } else if (!fresh && !made.has(keyOf(item)) && !heldBySource) {
            item.status = "rejected";
            item.decidedAt = now;
            item.evidence = { ...item.evidence, retired: staleTermRetirement };
            changed.add(item.id);
        }
    }

    for (const item of items) {
        if (
            item.kind === "question" &&
            item.status === "suggested" &&
            automated(item) &&
            item.decides.length > 0 &&
            item.decides.every((id) => changed.has(id))
        ) {
            item.status = "rejected";
            item.evidence = { ...item.evidence, retired: ASKED_AFRESH };
        }
    }
}

export interface TermThresholds {
    phonetic: number;
    unknownCandidate: number;
}

/**
 * A fix that belongs to the sentence it was made in: one ordinary word for another ("form", "from"), or another form of
 * the same word. Both spellings are right somewhere, so one earlier meeting does not say which one this meeting means.
 */
function fixesOnlyItsSentence(heard: string, fixed: string, wordCheck: WordCheck | undefined): boolean {
    const inDictionary = (word: string) => wordCheck?.verdict(word).class === "dictionary";
    if (folded(heard) === folded(fixed) || !inDictionary(heard) || !inDictionary(fixed)) {
        return false;
    }

    const lowerCase = heard === heard.toLowerCase() && fixed === fixed.toLowerCase();
    const acronym = fixed === fixed.toUpperCase();
    return lowerCase || (!acronym && wordFamily(heard) === wordFamily(fixed));
}

/**
 * A spelling fixed in an earlier meeting of the project, proposed again. It is sure (applied where a sure term is) only
 * when a person gave it or two meetings confirmed it, the ledger does not contradict it, and the old spelling is no
 * word the word check knows; anything else is a proposal nothing applies by itself.
 */
function taughtItems(options: TermSources & { wordCheck?: WordCheck }, keep: Set<string>): NewItem[] {
    const { record, meeting, wordCheck } = options;
    const known = knownWord(wordCheck);
    const decided = new Set(
        record.items.flatMap((item) =>
            // An item that a run itself put away is no answer (`refreshTermItems`).
            item.kind === "term" && item.status !== "suggested" && item.evidence?.retired !== staleTermRetirement
                ? [item.heard.toLowerCase()]
                : []
        )
    );
    const vocabulary = new Set(
        [
            ...options.sourceWords.map((word) => word.replacement ?? word.value),
            ...options.dictionary.entries.flatMap((entry) => (entry.type === "term" ? [entry.value] : [])),
        ].map((word) => word.toLowerCase())
    );

    return (options.taught ?? []).flatMap((spelling): NewItem[] => {
        const heard = spelling.heard.toLowerCase();

        if (keep.has(heard) || decided.has(heard)) {
            return [];
        }

        if (
            spelling.confirmations < CORRECTION_REPEATS &&
            fixesOnlyItsSentence(spelling.heard, spelling.fixed, wordCheck)
        ) {
            return [];
        }

        const matches = meeting.transcript.flatMap((entry, line) =>
            heardIn(entry.text, spelling.heard)
                .filter((hit) => hit.text !== spelling.fixed)
                .map(() => ({ atSec: entry.startSec, line }))
        );
        const first = matches[0];

        if (!first) {
            return [];
        }

        // With no word check nobody can say the old spelling is no word.
        const ordinary =
            !wordCheck ||
            vocabulary.has(heard) ||
            spelling.heard
                .trim()
                .split(/\s+/)
                .every((word) => known(word));
        const sure =
            !ordinary && !spelling.contested && (spelling.byPerson || spelling.confirmations >= CORRECTION_REPEATS);

        return [
            {
                kind: "term",
                status: "suggested",
                heard: spelling.heard,
                proposed: spelling.fixed,
                ...(first.atSec === undefined ? {} : { atSec: first.atSec }),
                confidence: sure ? TAUGHT_SURE_CONFIDENCE : TAUGHT_ONCE_CONFIDENCE,
                rules: [MeetingRule.FixedBefore],
                evidence: {
                    transcriptLine: first.line,
                    occurrences: matches.length,
                    confirmations: spelling.confirmations,
                    byPerson: spelling.byPerson,
                    ...(sure ? {} : { reviewOnly: true }),
                },
            },
        ];
    });
}

export function termItems(
    options: TermSources & {
        wordCheck?: WordCheck;
        wordQuestions?: { minOccurrences: number };
        termThresholds?: TermThresholds;
    }
): NewItem[] {
    const { meeting, dictionary, wordCheck } = options;
    const docs = contextDocuments(options.record);
    // Source vocabulary belongs to the provider account, across every project.
    // Keep an exact attestation, including the unchanged part of a clipped
    // phrase. A bare sound-alike from another conversation is not evidence.
    const vocab = proposalVocabulary(options, docs);
    // A word the dictionary keeps, or already replaces (a fix, a term's spoken form), needs no item and no question.
    const keep = dictionaryKeeps(dictionary);
    // A taught spelling is the proposal for its words: the other term rules leave them alone.
    const taught = taughtItems(options, keep);
    for (const item of taught) {
        if (item.kind === "term") {
            keep.add(item.heard.toLowerCase());
        }
    }
    const context = termsFromText(meeting.title, "title");
    const unknownCandidate = options.termThresholds?.unknownCandidate ?? 0.8;
    const suspects = findSuspectTerms({
        entries: meeting.transcript,
        vocab,
        context,
        wordCheck,
        minConfidence: options.termThresholds && options.termThresholds.phonetic * 100,
    }).filter((suspect) => !keep.has(suspect.heard.toLowerCase()));
    const heardUnknown = wordCheck
        ? findUnknownWords({
              entries: meeting.transcript,
              vocab,
              wordCheck,
              context,
              skip: new Set([
                  ...keep,
                  ...suspects.map((suspect) => suspect.heard.toLowerCase()),
                  ...restartedWords(meeting.transcript),
                  ...termWords(vocab),
              ]),
          })
        : [];
    // A keep entry covers the forms of its word ("mokovaný" keeps "mokovanejm" too), and slang is said on purpose,
    // unless the form itself repeats: then it is asked in the group `words` (W5: two forms can be two terms).
    const minOccurrences = options.wordQuestions?.minOccurrences ?? DEFAULT_WORD_MIN_OCCURRENCES;
    const keptFamilies = new Set([...keep].map(wordFamily));
    const onPurpose = spokenOnPurpose(
        heardUnknown.map((word) => word.heard),
        knownWord(wordCheck)
    );
    const unknown = heardUnknown.filter(
        (word) =>
            (word.candidates.some(
                (candidate) =>
                    candidate.confidence / 100 >= unknownCandidate &&
                    (candidate.source === "meeting" || acronymStem(word.heard))
            ) ||
                !onPurpose.has(word.heard.toLowerCase()) ||
                word.occurrences >= minOccurrences) &&
            !keptFamilies.has(wordFamily(word.heard))
    );
    log.debug(
        {
            vocab: vocab.length,
            suspects: suspects.length,
            unknown: unknown.length,
            onPurpose: onPurpose.size,
            kept: keep.size,
        },
        "term suggestions"
    );

    // R2.5: a word close to a term or its spoken form, below the score that replaces it silently.
    const applyAt = (dictionary.fuzzy ?? DEFAULT_FUZZY).apply;
    const fuzzy = new Map<
        string,
        { heard: string; value: string; score: number; atSec?: number; line?: number; occurrences: number }
    >();

    for (const match of fuzzyMatches({ entries: meeting.transcript, dictionary }).filter(
        (candidate) =>
            candidate.score < applyAt &&
            !keep.has(candidate.heard.toLowerCase()) &&
            (!wordCheck || allowsFuzzyTerm(candidate.heard, wordCheck))
    )) {
        const key = `${match.heard.toLowerCase()}|${match.value}`;
        const seen = fuzzy.get(key);
        fuzzy.set(key, {
            heard: match.heard,
            value: match.value,
            score: match.score,
            atSec: seen?.atSec ?? meeting.transcript[match.line]?.startSec,
            line: seen ? seen.line : match.line,
            occurrences: (seen?.occurrences ?? 0) + 1,
        });
    }

    const fuzzyItems: NewItem[] = [...fuzzy.values()].map((match) => ({
        kind: "term",
        status: "suggested",
        heard: match.heard,
        proposed: match.value,
        ...(match.atSec !== undefined ? { atSec: match.atSec } : {}),
        confidence: Math.round(match.score * 100) / 100,
        rules: [MeetingRule.DictionaryFuzzy],
        evidence: {
            occurrences: match.occurrences,
            ...(match.atSec !== undefined && match.line !== undefined ? { transcriptLine: match.line } : {}),
        },
    }));

    return [
        ...(options.documentTerms ? structuredClone([...options.documentTerms]) : documentItems(options, docs)),
        ...taught,
        ...fuzzyItems,
        ...suspects.flatMap((suspect) => {
            // A code name or another case of the same word keeps the heard words: no replacement to suggest.
            const best = suspect.candidates.find((candidate) => !keepsHeardWords(suspect.heard, candidate));

            if (!best) {
                return [];
            }

            return [
                {
                    kind: "term" as const,
                    status: "suggested" as const,
                    heard: suspect.heard,
                    proposed: best.term,
                    ...(suspect.examples[0]?.atSec !== undefined ? { atSec: suspect.examples[0].atSec } : {}),
                    confidence: best.confidence / 100,
                    rules: [MeetingRule.PhoneticTerm, ...(suspect.needsConfirmation ? [MeetingRule.SummaryName] : [])],
                    evidence: {
                        source: best.source,
                        candidateSources: suspect.candidates.map((candidate) => ({
                            term: candidate.term,
                            source: candidate.source,
                        })),
                        occurrences: suspect.occurrences,
                        examples: suspect.examples,
                        match: suspect.kind,
                        candidates: suspect.candidates.map(
                            (candidate) => `${candidate.term} ${candidate.confidence} %`
                        ),
                        candidateScores: candidateScoresOf(suspect.candidates),
                    },
                },
            ];
        }),
        // Weak phonetic matches remain evidence; an observed one-edit match can be proposed.
        ...unknown.flatMap((word): NewItem[] => {
            const proposed = word.candidates.find((candidate) => candidate.confidence / 100 >= unknownCandidate);

            if (!proposed && lonelyWord(word.heard, word.occurrences, minOccurrences)) {
                return [];
            }

            return [
                {
                    kind: "term",
                    status: "suggested",
                    heard: word.heard,
                    ...(proposed ? { proposed: proposed.term } : {}),
                    ...(word.examples[0]?.atSec !== undefined ? { atSec: word.examples[0].atSec } : {}),
                    confidence: proposed ? proposed.confidence / 100 : UNKNOWN_WORD_CONFIDENCE,
                    rules: [MeetingRule.UnknownWord],
                    evidence: {
                        occurrences: word.occurrences,
                        examples: word.examples,
                        verdict: word.verdict,
                        wordCheck: wordCheck?.provider,
                        candidateSources: word.candidates.map((candidate) => ({
                            term: candidate.term,
                            source: candidate.source,
                        })),
                        candidates: word.candidates.map((candidate) => `${candidate.term} ${candidate.confidence} %`),
                        candidateScores: candidateScoresOf(word.candidates),
                    },
                },
            ];
        }),
    ];
}

/**
 * A term's candidates typed, each with its confidence 0 to 1 as an item's (WaveB-Plan decision 7): a review row shows
 * them on its choices. `candidates` keeps the "EMP 82 %" strings older readers print.
 */
function candidateScoresOf(candidates: Array<{ term: string; confidence: number }>) {
    return candidates.map((candidate) => ({ term: candidate.term, confidence: candidate.confidence / 100 }));
}
