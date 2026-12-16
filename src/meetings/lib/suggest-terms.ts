import { basename, extname } from "node:path";
import { isJsonObject } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, resolveDictionary } from "@genesiscz/utils/meetings/config";
import { isPersonActor, type MeetingItem, type MeetingRecord } from "@genesiscz/utils/meetings/record";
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
import { heardIn, LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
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
    termFixPattern,
    termFixReplacement,
    termsFromText,
    type VocabTerm,
} from "@genesiscz/utils/transcribe/terms";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { contextEntryText } from "./context-file";
import type { NewItem } from "./new-item";
import type { ContextProject } from "./project-suggestions";
import { DEFAULT_WORD_MIN_OCCURRENCES, heardTimes } from "./questions";
import { contextScreenIdentifiers, contextSpellingEvidence } from "./screen-leads";
import type { ScreenContextTimeline, TimedScreenText } from "./screen-timeline";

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
export function spokenOnPurpose(words: string[], known: (word: string) => boolean): Set<string> {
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
                    englishRoots(word).some((root) => root.length >= 3 && known(root))
            )
            .map((word) => word.toLowerCase())
    );
}

/** A word (or an English root) the language knows: English, or what the word check does not call unknown. */
export function knownWord(wordCheck: WordCheck | undefined): (word: string) => boolean {
    return (word) => isEnglishWord(word) || (wordCheck !== undefined && wordCheck.verdict(word).class !== "unknown");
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

/** A word no dictionary layer knows and no term matches: probably misheard, but into what is open. */
const UNKNOWN_WORD_CONFIDENCE = 0.3;

export interface TermSources {
    meeting: SourceMeeting;
    record: MeetingRecord;
    /** How a quote names its source (`languages.<global.language>.render`): "(čte z WikiProposals, ř. 33)". */
    sourceLabels?: { readAloudLabel: string; lineLabel: string };
    dictionary: ResolvedDictionary;
    sourceWords: DictionaryCandidate[];
    /** `global.suggest.restatedIdentifiers`: `skip` (the default) adds no meaning a plain code name only restates. */
    restatedIdentifiers?: "skip" | "mark";
}

/** UTF-16 offsets into the original entry text, independent from any corrected rendering. */
export interface ContextTermOccurrence {
    entry: number;
    atSec: number;
    from: number;
    to: number;
    heard: string;
}

type GlossaryOrigin = { kind: "global" } | { kind: "meeting"; meeting: string } | { kind: "project"; project: string };

interface ContextTermBase {
    occurrence: ContextTermOccurrence;
    replacement: string;
    meaning?: string;
}

export type ContextTermLead =
    | (ContextTermBase & { authority: "confirmed"; itemId: string; decisionToken: string })
    | (ContextTermBase & {
          authority: "review";
          evidence:
              | { kind: "glossary"; origin: GlossaryOrigin; screen?: TimedScreenText }
              | {
                    kind: "ocr";
                    screen: TimedScreenText;
                };
      });

type SavedTerm = Extract<MeetingItem, { kind: "term" }>;
const APPROVED_TERM_ACTIONS = new Set(["add", "answer", "confirm", "rephrase", "respell"]);

function termOccurrences(term: SavedTerm, lines: TranscriptLines): Array<ContextTermBase> {
    const rawIndex = term.evidence?.transcriptLine;
    const line = typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : undefined;
    if (!term.heard.trim() || term.quote || (!term.proposed?.trim() && !term.meaning && term.status === "confirmed")) {
        return [];
    }

    const at = term.atSec !== undefined ? [{ atSec: term.atSec, line }] : [];
    const anchors = term.meaning ? at : (term.reach?.lines ?? at);
    const fix = {
        heard: term.heard,
        replacement: term.proposed ?? term.heard,
        heardStem: term.heardStem,
        proposedStem: term.proposedStem,
    };
    const pattern = termFixPattern(term.meaning ? { heard: term.heard, replacement: term.heard } : fix);
    const has = (entry: TranscriptEntry) => new RegExp(pattern.source, pattern.flags.replace("g", "")).test(entry.text);
    const result: ContextTermBase[] = [];

    for (const anchor of anchors) {
        const found = lines.resolve(anchor, has);
        if (found.kind !== "found" || (anchor.line !== undefined && anchor.line !== found.index)) {
            return [];
        }

        const entry = lines.entries[found.index]!;
        if (entry.startSec === undefined || !Number.isFinite(entry.startSec)) {
            return [];
        }

        const matches = [...entry.text.matchAll(pattern)];
        for (const match of term.meaning ? matches.slice(0, 1) : matches) {
            result.push({
                occurrence: {
                    entry: found.index,
                    atSec: entry.startSec,
                    from: match.index,
                    to: match.index + match[0].length,
                    heard: match[0],
                },
                replacement: term.meaning ? match[0] : termFixReplacement(fix, match[1]),
                ...(term.meaning ? { meaning: term.meaning } : {}),
            });
        }
    }

    return result;
}

function overlaps(left: ContextTermOccurrence, right: ContextTermOccurrence): boolean {
    return left.entry === right.entry && left.from < right.to && right.from < left.to;
}

function sourceTermWindow(lines: TranscriptLines, target: ContextTermOccurrence) {
    const entry = lines.entries[target.entry]!;
    const exact = entry.words?.filter(
        ({ range }) => range.location === target.from && range.location + range.length === target.to
    );
    const word = exact?.[0];
    if (exact?.length) {
        return exact.length === 1 &&
            word?.sourceId &&
            Number.isFinite(word.startSec) &&
            Number.isFinite(word.endSec) &&
            word.endSec > word.startSec &&
            word.startSec >= target.atSec - LINE_AT_TOLERANCE_SEC &&
            (entry.endSec === undefined || word.endSec <= entry.endSec)
            ? { fromSec: word.startSec, toSec: word.endSec }
            : undefined;
    }

    // Repeated untimed text has several possible moments. A short non-repeating line can serve as one context window.
    return heardIn(entry.text, target.heard).length === 1 ? lines.span(target.entry) : undefined;
}

function contextualGlossary(options: { record: MeetingRecord; config: MeetingsConfig; project: ContextProject }) {
    const { record, config, project } = options;
    const allowed = project.kind === "assigned" && project.configured ? project.project : undefined;
    const effective = resolveDictionary(config, { project: allowed, meeting: record.dictionary });
    const ownEntries = new Set(record.dictionary?.entries);
    const projectEntries = new Set(allowed ? config.projects[allowed]?.dictionary?.entries : []);
    const entries = effective.entries.flatMap((entry) => {
        const origin: GlossaryOrigin = ownEntries.has(entry)
            ? { kind: "meeting", meeting: record.id }
            : allowed && projectEntries.has(entry)
              ? { kind: "project", project: allowed }
              : { kind: "global" };
        if (entry.type === "fix") {
            return [{ form: entry.value, replacement: entry.substitution, sensitive: entry.caseSensitive, origin }];
        }

        return entry.type === "term"
            ? (entry.spoken ?? []).map((form) => ({
                  form,
                  replacement: entry.value,
                  sensitive: false,
                  origin,
              }))
            : [];
    });
    const keeps = new Set(
        effective.entries.filter((entry) => entry.type === "keep").map((entry) => entry.value.toLowerCase())
    );
    return { entries, keeps };
}

function atOccurrence(entry: number, atSec: number, from: number, heard: string): ContextTermOccurrence {
    return { entry, atSec, from, to: from + heard.length, heard };
}

function acceptedAddressedTerms(record: MeetingRecord, lines: TranscriptLines) {
    const leads: ContextTermLead[] = [];
    const settled: ContextTermOccurrence[] = [];
    const refused = new Set<string>();
    for (const item of record.items) {
        if (item.kind !== "term" || item.status === "suggested") {
            continue;
        }

        const matches = termOccurrences(item, lines);
        settled.push(...matches.map((match) => match.occurrence));
        if (
            item.status === "rejected" &&
            item.scope === "everywhere" &&
            !item.reach?.lines &&
            isPersonActor(item.decision?.actor?.kind)
        ) {
            refused.add(item.heard.toLowerCase());
        }

        if (
            item.status === "confirmed" &&
            item.decision?.entry &&
            APPROVED_TERM_ACTIONS.has(item.decision.entry.action) &&
            isPersonActor(item.decision.actor?.kind)
        ) {
            for (const match of matches) {
                leads.push({ ...match, authority: "confirmed", itemId: item.id, decisionToken: item.decision.token });
            }
        }
    }

    return { leads, refused, settled: Map.groupBy(settled, (occurrence) => occurrence.entry) };
}

function independentTerms(candidates: ContextTermLead[]): ContextTermLead[] {
    const rank = (lead: ContextTermLead) =>
        lead.authority === "confirmed" ? 2 : Number(lead.evidence.kind === "glossary");
    const sameEdit = (lead: ContextTermLead, other: ContextTermLead) =>
        lead.occurrence.from === other.occurrence.from &&
        lead.occurrence.to === other.occurrence.to &&
        lead.replacement === other.replacement &&
        lead.meaning === other.meaning;
    const unique: ContextTermLead[] = [];
    for (const leads of Map.groupBy(candidates, (lead) => lead.occurrence.entry).values()) {
        const selected: ContextTermLead[] = [];
        for (const lead of leads) {
            if (
                leads.some(
                    (other) =>
                        overlaps(lead.occurrence, other.occurrence) &&
                        (rank(other) > rank(lead) || (rank(other) === rank(lead) && !sameEdit(lead, other)))
                ) ||
                selected.some((other) => sameEdit(lead, other))
            ) {
                continue;
            }

            selected.push(lead);
        }

        unique.push(...selected);
    }

    return unique.sort((a, b) => a.occurrence.entry - b.occurrence.entry || a.occurrence.from - b.occurrence.from);
}

/** Candidate spelling edits, grounded in existing evidence and never applied here. */
export function contextTermLeads(options: {
    record: MeetingRecord;
    entries: readonly TranscriptEntry[];
    config: MeetingsConfig;
    project: ContextProject;
    timeline?: ScreenContextTimeline;
}): ContextTermLead[] {
    const { entries, record, timeline } = options;
    const lines = new TranscriptLines(entries);
    const { leads, refused, settled } = acceptedAddressedTerms(record, lines);
    const glossary = contextualGlossary(options);
    const screenByWord = new Map<string, Set<string>>();
    for (const observation of timeline?.observations ?? []) {
        for (const term of contextScreenIdentifiers(observation)) {
            const key = term.toLowerCase();
            const forms = screenByWord.get(key) ?? new Set<string>();
            forms.add(term);
            screenByWord.set(key, forms);
        }
    }

    const held = (occurrence: ContextTermOccurrence) =>
        glossary.keeps.has(occurrence.heard.toLowerCase()) ||
        refused.has(occurrence.heard.toLowerCase()) ||
        (settled.get(occurrence.entry) ?? []).some((other) => overlaps(occurrence, other));
    const nearby = (occurrence: ContextTermOccurrence) => {
        const window = timeline && sourceTermWindow(lines, occurrence);
        return window ? timeline.near(window) : [];
    };

    for (const [index, entry] of entries.entries()) {
        const { text, startSec } = entry;
        if (startSec === undefined || !Number.isFinite(startSec)) {
            continue;
        }

        for (const known of glossary.entries) {
            for (const hit of heardIn(text, known.form)) {
                const occurrence = atOccurrence(index, startSec, hit.at, hit.text);
                if (
                    hit.text === known.replacement ||
                    (known.sensitive && hit.text !== known.form) ||
                    /[_\p{M}-]$/u.test(text.slice(0, occurrence.from)) ||
                    /^[_\p{M}-]/u.test(text.slice(occurrence.to)) ||
                    held(occurrence)
                ) {
                    continue;
                }

                const screen = contextSpellingEvidence(nearby(occurrence), known.replacement);
                leads.push({
                    authority: "review",
                    occurrence,
                    replacement: known.replacement,
                    evidence: { kind: "glossary", origin: known.origin, ...(screen ? { screen } : {}) },
                });
            }
        }

        if (!timeline || screenByWord.size === 0) {
            continue;
        }

        for (const match of text.matchAll(/[\p{L}\p{N}\p{M}_-]+/gu)) {
            const heard = match[0];
            const forms = screenByWord.get(heard.toLowerCase());
            const occurrence = atOccurrence(index, startSec, match.index, heard);
            if (!forms || held(occurrence)) {
                continue;
            }

            const window = nearby(occurrence);
            const supported = [...forms].flatMap((replacement) => {
                const screen = contextSpellingEvidence(window, replacement);
                return screen ? [{ replacement, screen }] : [];
            });
            const first = supported[0];
            if (supported.length === 1 && first && first.replacement !== heard) {
                leads.push({
                    authority: "review",
                    occurrence,
                    replacement: first.replacement,
                    evidence: { kind: "ocr", screen: first.screen },
                });
            }
        }
    }

    return independentTerms(leads);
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

/** The term part of `evidence --raw`: the same vocabulary as the term rules, with no threshold of their own. */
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
    known?: (word: string) => boolean;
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

export interface TermThresholds {
    phonetic: number;
    unknownCandidate: number;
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
    const vocab = termVocabulary(options, docs);
    // A word the dictionary keeps, or already replaces (a fix, a term's spoken form), needs no item and no question.
    const keep = dictionaryKeeps(dictionary);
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
              skip: new Set([...keep, ...suspects.map((suspect) => suspect.heard.toLowerCase())]),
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
        ...documentItems(options, docs),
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
        ...unknown.map((word): NewItem => {
            const proposed = word.candidates.find((candidate) => candidate.confidence / 100 >= unknownCandidate);
            return {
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
            };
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
