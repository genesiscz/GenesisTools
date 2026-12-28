import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { levenshteinDistance, similarityScore } from "@genesiscz/utils/fuzzy-match";
import { SafeJSON } from "@genesiscz/utils/json";
import { CZECH, CZECH_ENDINGS, caseStems, MIN_STEM, stemOf } from "./languages/cs";
import type { WordCheck, WordVerdict } from "./languages/word-check";
import { heardPattern, LINE_AT_TOLERANCE_SEC } from "./lines";
import type { TranscriptEntry } from "./types";

/**
 * Finds words a speech recognizer probably misheard, by comparing every 1 to 3 word run of the
 * transcript with a vocabulary of terms that should appear instead.
 *
 * Scoring: edit distance on the raw text, on a phonetic key, and on the key's consonant skeleton, mixed
 * into one confidence. The phonetic key is tuned for Czech speakers saying English jargon, which
 * no published phonetic algorithm covers.
 */

export interface VocabTerm {
    term: string;
    source: string;
}

export interface TermCandidate {
    term: string;
    /** 0 to 100. */
    confidence: number;
    source: string;
}

/** One place a suspect was heard, with the sentences around it, so a person can judge it without the transcript. */
export interface TermExample {
    atSec?: number;
    speaker: string;
    before?: string;
    /** The sentence with the heard run marked as `==run==`. */
    sentence: string;
    after?: string;
}

export interface TermSuggestion {
    heard: string;
    occurrences: number;
    /** `stem`: the heard word is an inflected form (Czech case ending), so a plain swap would break grammar. */
    kind: "exact" | "stem";
    candidates: TermCandidate[];
    examples: TermExample[];
    /** The top candidate is a person's name that only the meeting's summary proposes: a person checks it first. */
    needsConfirmation?: boolean;
}

export const DEFAULT_MIN_CONFIDENCE = 70;
const MAX_CANDIDATES = 3;
const CONTEXT_BONUS = 0.05;
const STEM_PENALTY = 0.92;
const MIN_KEY_LENGTH = 4;
/** A term this short matches too many ordinary words, so it must match almost exactly. */
const SHORT_KEY = 4;
const SHORT_KEY_MIN = 0.9;
/** A longer run replaces a shorter one only when it scores clearly better. */
const LONGER_RUN_MARGIN = 3;
/** A term followed by at most this many letters is the term with a Czech case ending, not a mishearing. */
const MAX_ENDING = 3;
/** Czech verb endings ("-ovat") are longer, so a phonetic prefix match allows one more letter. */
const MAX_SOUND_ENDING = 4;
/** Candidates shown under a suspect whose best match passed the threshold may sit this far below it. */
const CANDIDATE_SPREAD = 20;
const ENGLISH_WORDS_PATH = "/usr/share/dict/words";
let englishWords: Set<string> | undefined;

/** A real English word ("reject", "transcript") is what the speaker said, not a mishearing. */
export function isEnglishWord(word: string): boolean {
    if (!englishWords) {
        englishWords = existsSync(ENGLISH_WORDS_PATH)
            ? new Set(readFileSync(ENGLISH_WORDS_PATH, "utf8").toLowerCase().split("\n"))
            : new Set();
    }

    return englishWords.has(word.toLowerCase());
}

/** Terms that come up in development meetings. The vocabulary always includes them. */
export const DEV_GLOSSARY = [
    "React",
    "React Query",
    "TanStack Query",
    "React Native",
    "Redux",
    "Redux Toolkit",
    "Redux Saga",
    "saga",
    "sagas",
    "Zustand",
    "Jotai",
    "Recoil",
    "MobX",
    "TypeScript",
    "JavaScript",
    "ESLint",
    "Prettier",
    "Biome",
    "Vite",
    "Rsbuild",
    "Rspack",
    "webpack",
    "Next.js",
    "Expo",
    "Storybook",
    "Figma",
    "Vitest",
    "Jest",
    "Playwright",
    "Cypress",
    "GraphQL",
    "Apollo",
    "Axios",
    "Zod",
    "Tailwind",
    "Node.js",
    "Bun",
    "npm",
    "pnpm",
    "GitHub",
    "GitLab",
    "merge request",
    "pull request",
    "Claude",
    "Codex",
    "Cursor",
    "Docker",
    "Kubernetes",
    "useQuery",
    "useMutation",
    "useSelector",
    "queryKey",
    "queryOptions",
    "queryClient",
    "staleTime",
    "invalidate",
    "refetch",
    "SkeletonLoader",
    "reducer",
    "middleware",
    "selector",
    "dispatch",
    "Suspense",
];

/** Czech and English spellings of one sound collapse to one letter, so "Zushtent" and "Zustand" meet. */
const SOUND_RULES: Array<[RegExp, string]> = [
    [/sch|sh|š|ś/g, "s"],
    [/zh|ž/g, "z"],
    [/tch|ch|č|ć/g, "c"],
    [/ř/g, "r"],
    [/ck|q/g, "k"],
    [/ph/g, "f"],
    [/th/g, "t"],
    [/x/g, "ks"],
    [/w/g, "v"],
    [/[yj]/g, "i"],
    [/c(?=[aoutkdr]|$)/g, "k"],
    [/c/g, "s"],
    [/ou|au/g, "a"],
];

/** Letters only Czech writes. A run that has one is a Czech word, so it is never a misheard English term. */
const CZECH_LETTERS = /[áčďéěíňóřšťúůýž]/i;
const CZECH_COPULA =
    /^(?:není|(?:ne)?(?:jsem|jsi|je|jsme|jste|jsou|byl[aoiy]?|budu|bude[šm]?|budeme|budete|budou|být|buď(?:me|te)?))$/iu;

/** Capitals and digits are the spelling; a lowercase Czech ending belongs to the sentence. */
export function acronymStem(word: string): string | undefined {
    const match = /^(\p{Lu}[\p{Lu}\p{N}]+)(\p{Ll}*)$/u.exec(word);
    if (!match) {
        return undefined;
    }

    const stem = match[1]!;
    return !match[2] || CZECH.loanStems(word).includes(stem) ? stem : undefined;
}

export function phoneticKey(value: string): string {
    let key = value.toLowerCase();

    for (const [pattern, replacement] of SOUND_RULES) {
        key = key.replace(pattern, replacement);
    }

    return key
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .replace(/[^a-z0-9]/g, "")
        .replace(/(.)\1+/g, "$1");
}

/** The consonants after the first letter, which survive accent and vowel errors best. */
function skeleton(key: string): string {
    return key.slice(0, 1) + key.slice(1).replace(/[aeiou]/g, "");
}

function compact(value: string): string {
    return value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** "React Query" and "useSelector" are two parts each; a run of N words may only match a term of N or more parts. */
function termParts(term: string): string[] {
    return term.split(/[\s._-]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean);
}

/** Each heard word of a multi-word run must sound like its own part of the term, or the run glued on a neighbour. */
const PART_MIN = 0.5;

interface IndexedTerm extends VocabTerm {
    key: string;
    skeleton: string;
    compact: string;
    parts: number;
    partKeys: string[];
}

interface RunKeys {
    run: string;
    words: number;
    key: string;
    skeleton: string;
    compact: string;
}

function indexTerm(term: VocabTerm): IndexedTerm {
    const key = phoneticKey(term.term);
    const parts = termParts(term.term);
    return {
        ...term,
        key,
        skeleton: skeleton(key),
        compact: compact(term.term),
        parts: parts.length,
        partKeys: parts.map(phoneticKey),
    };
}

function runKeys(run: string): RunKeys {
    const key = phoneticKey(run);
    return { run, words: run.split(" ").length, key, skeleton: skeleton(key), compact: compact(run) };
}

function mix(run: RunKeys, term: IndexedTerm, runKey = run.key): number {
    const runSkeleton = runKey === run.key ? run.skeleton : skeleton(runKey);
    return (
        0.45 * similarityScore(runKey, term.key) +
        0.35 * similarityScore(runSkeleton, term.skeleton) +
        0.2 * similarityScore(run.compact, term.compact)
    );
}

/** Every heard word sounds like one of the term's parts, in order ("kategorie data" fits CategoryData, "kategorie a" does not). */
function partsMatch(run: RunKeys, term: IndexedTerm): boolean {
    let next = 0;

    for (const word of run.run.split(" ")) {
        // The term itself inside a longer run ("ten TanStack") was heard right, and the word beside it is not part of it.
        if (compact(word) === term.compact) {
            return false;
        }

        const key = phoneticKey(word);
        let found = -1;

        for (let part = next; part < term.partKeys.length; part++) {
            // One sound says nothing about a longer part: "a" is no misheard "ALL".
            if (
                key === term.partKeys[part] ||
                (key.length > 1 && similarityScore(key, term.partKeys[part]!) >= PART_MIN)
            ) {
                found = part;
                break;
            }
        }

        if (found < 0) {
            return false;
        }

        next = found + 1;
    }

    return true;
}

/** Scores `run` against one term; `stem` when only the run minus a Czech case ending matches. */
function scorePair(run: RunKeys, term: IndexedTerm): { value: number; kind: TermSuggestion["kind"] } | undefined {
    if (run.words > term.parts || run.key[0] !== term.key[0] || term.key.length < 3) {
        return undefined;
    }

    if (run.words > 1 && !partsMatch(run, term)) {
        return undefined;
    }

    const floor = term.key.length <= SHORT_KEY ? SHORT_KEY_MIN : 0;
    const lengthGap = Math.abs(run.key.length - term.key.length);

    if (lengthGap <= Math.max(2, term.key.length / 2)) {
        const value = mix(run, term);

        if (value >= floor) {
            return { value, kind: "exact" };
        }
    }

    if (run.words === 1 && run.key.length > term.key.length + 1 && run.key.length <= term.key.length + 4) {
        const value = mix(run, term, run.key.slice(0, term.key.length)) * STEM_PENALTY;

        if (value >= floor) {
            return { value, kind: "stem" };
        }
    }

    return undefined;
}

/**
 * Scores heard runs against written words (a screen's text) with the score the vocabulary match uses, 0 to 100. It keys
 * each run and each written term once, so one matcher serves many runs over the same text.
 */
export class SoundMatcher {
    private readonly runs = new Map<string, RunKeys>();
    private readonly written = new Map<string, IndexedTerm>();

    /** Undefined when `written` cannot be the run: another first sound, fewer parts than the run has words, under 3 letters. */
    score(heard: string, written: string): number | undefined {
        const scored = scorePair(this.runOf(heard), this.writtenOf(written));
        return scored ? Math.round(scored.value * 100) : undefined;
    }

    /**
     * The second matcher, for a word misheard at its first sound (`pejlout` heard, `Payload` written is the first one's
     * job; `bejlout` heard is this one's): the score as if the heard first sound were the written one, times
     * {@link FIRST_SOUND_PENALTY}. Undefined when the first sounds are the same (`score` answers those), when the
     * written form is more than one word (a changed first sound then fits any word before it: "to merge" for
     * "nemergeoval"), or too short for its other sounds to carry it ({@link FIRST_SOUND_MIN_KEY}).
     */
    scoreOtherStart(heard: string, written: string): number | undefined {
        if (/\s/.test(written.trim())) {
            return undefined;
        }

        const run = this.runOf(heard);
        const term = this.writtenOf(written);

        // The same first letter keyed apart is the c rule (`CMS` keys as `sms`, `comes` as `komes`), not a mishearing.
        if (
            !run.key ||
            firstLetter(heard) === firstLetter(written) ||
            !confusedFirstSounds(run.key[0]!, term.key[0]!) ||
            term.key.length < FIRST_SOUND_MIN_KEY
        ) {
            return undefined;
        }

        const key = term.key[0] + run.key.slice(1);
        const scored = scorePair({ ...run, key, skeleton: skeleton(key) }, term);
        return scored ? Math.round(scored.value * FIRST_SOUND_PENALTY * 100) : undefined;
    }

    private runOf(heard: string): RunKeys {
        let run = this.runs.get(heard);

        if (!run) {
            run = runKeys(heard.trim().split(/\s+/).join(" "));
            this.runs.set(heard, run);
        }

        return run;
    }

    private writtenOf(written: string): IndexedTerm {
        let term = this.written.get(written);

        if (!term) {
            term = indexTerm({ term: written, source: "written" });
            this.written.set(written, term);
        }

        return term;
    }
}

/**
 * First sounds speech-to-text mistakes for each other, as the keys write them: a voiced and a voiceless pair, and the
 * k, g, h and s that c, č, ch and k become (`ČNApi` heard keys as `snapi`, `con-api` written as `konapi`).
 * Measured on three recorded meetings (2026-11-25): any other first sound matched another word far more often than
 * the misheard one.
 */
const FIRST_SOUND_CONFUSIONS: ReadonlySet<string> = new Set(["bp", "dt", "gk", "hk", "gh", "fv", "sz", "ks"]);

/** The first letter as written, `ch` as one: `ČNApi` starts with `č`, `CHNAPI` with `ch`, `con-api` with `c`. */
function firstLetter(text: string): string {
    const lower = text.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, "");
    return lower.startsWith("ch") ? "ch" : lower.slice(0, 1);
}

function confusedFirstSounds(a: string, b: string): boolean {
    return a !== b && FIRST_SOUND_CONFUSIONS.has([a, b].sort().join(""));
}

/** A written word the second matcher may reach needs this many sounds: a short one with another first sound is another word. */
const FIRST_SOUND_MIN_KEY = 5;
/** The second matcher's score is the first one's times this: a changed first sound is weaker evidence. */
const FIRST_SOUND_PENALTY = 0.9;

const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}.'-]*/gu;

function words(text: string): string[] {
    return (text.match(WORD_RE) ?? []).map((w) => w.replace(/[.'-]+$/, ""));
}

/**
 * Proper nouns and code names from the meeting's summary and title: the summary model usually
 * spells jargon right. A capitalized word at the start of a sentence, bullet or heading is only
 * the grammar of the summary, so it is skipped.
 */
export function termsFromText(text: string, source: string): VocabTerm[] {
    const found = new Set<string>();
    const pattern = /(^|[^\n.:!?#\-*)][ \t])((?:[A-Z][\w.]*[a-z]\w*|[a-z]+[A-Z]\w*)(?:[ \t]+[A-Z]\w+)?)/gm;

    for (const match of text.matchAll(pattern)) {
        const term = match[2]!.replace(/\.$/, "");

        if (!CZECH_LETTERS.test(term)) {
            found.add(term);
        }
    }

    return [...found].map((term) => ({ term, source }));
}

/** A `--vocab` file: a package.json (its dependency names) or plain text with one term per line. */
export function termsFromFile(path: string): VocabTerm[] {
    const raw = readFileSync(path, "utf8");
    const source = basename(path);

    if (path.endsWith(".json")) {
        const pkg = SafeJSON.parse(raw) as Record<string, Record<string, string> | undefined>;
        const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });

        return names.flatMap((name) => {
            const bare = name.replace(/^@[^/]+\//, "");
            return [
                { term: bare, source },
                { term: bare.replace(/[-_]/g, " "), source },
            ];
        });
    }

    return raw
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"))
        .map((term) => ({ term, source }));
}

function usefulTerm(term: string): boolean {
    return !term.includes("@") && term.split(/\s+/).length <= 3 && compact(term).length >= 3;
}

/** Dedupes by spelling; the first source that named a term keeps it. */
export function buildVocabulary(groups: VocabTerm[][]): VocabTerm[] {
    const seen = new Map<string, VocabTerm>();

    for (const term of groups.flat()) {
        const key = compact(term.term);

        if (usefulTerm(term.term) && !seen.has(key)) {
            seen.set(key, term);
        }
    }

    // "Reduxu" from a Czech summary is "Redux" with a case ending; keeping both splits the votes.
    return [...seen.entries()]
        .filter(([key]) => ![1, 2].some((cut) => key.length - cut >= 3 && seen.has(key.slice(0, -cut))))
        .map(([, term]) => term);
}

interface Scored {
    heard: string;
    kind: TermSuggestion["kind"];
    candidates: TermCandidate[];
    best: number;
}

/** A vocabulary grouped by the first letter of its phonetic key, since a match must share it. */
class TermIndex {
    private readonly byFirst = new Map<string, IndexedTerm[]>();
    private readonly known = new Set<string>();
    private readonly knownKeys = new Set<string>();
    /** Czech stems of one-word terms: "Figmy" and "Figmě" are "Figma". */
    private readonly knownStems = new Set<string>();

    constructor(
        vocab: VocabTerm[],
        private readonly wordCheck?: WordCheck
    ) {
        for (const term of vocab.map(indexTerm)) {
            this.known.add(term.compact);
            this.knownKeys.add(term.key);

            if (term.parts === 1 && stemOf(term.term).length >= MIN_STEM) {
                this.knownStems.add(stemOf(term.term));
            }

            const bucket = this.byFirst.get(term.key[0] ?? "") ?? [];
            bucket.push(term);
            this.byFirst.set(term.key[0] ?? "", bucket);
        }
    }

    /** True when the run is a term, or a term plus a short case ending ("Reduxu", "reducery"). */
    isKnown(run: RunKeys): boolean {
        if (this.known.has(run.compact)) {
            return true;
        }

        const acronym = acronymStem(run.run);
        if (acronym) {
            // A capital belongs to the acronym. Only a lowercase suffix can be its case ending.
            return this.known.has(compact(acronym));
        }

        if (run.words === 1 && this.knownStems.has(stemOf(run.run))) {
            return true;
        }

        for (let cut = 1; cut <= MAX_ENDING && cut < run.compact.length - 2; cut++) {
            if (this.known.has(run.compact.slice(0, -cut))) {
                return true;
            }
        }

        for (let cut = 1; cut <= MAX_SOUND_ENDING && cut < run.key.length - 3; cut++) {
            if (this.knownKeys.has(run.key.slice(0, -cut))) {
                return true;
            }
        }

        return false;
    }

    score(run: RunKeys, context: Set<string>, minConfidence: number): Scored | undefined {
        if (run.key.length < MIN_KEY_LENGTH) {
            return undefined;
        }

        const candidates: Array<TermCandidate & { kind: TermSuggestion["kind"] }> = [];
        const last = run.words > 1 ? run.run.slice(run.run.lastIndexOf(" ") + 1) : undefined;
        const preservedTail =
            last && this.wordCheck && isCzechSpeech(this.wordCheck.verdict(last))
                ? ` ${last.toLowerCase()}`
                : undefined;

        for (const term of this.byFirst.get(run.key[0]!) ?? []) {
            if (preservedTail && !term.term.toLowerCase().endsWith(preservedTail)) {
                continue;
            }

            const scored = scorePair(run, term);

            if (!scored) {
                continue;
            }

            const bonus = context.has(term.compact) ? CONTEXT_BONUS : 0;
            const confidence = Math.round(Math.min(1, scored.value + bonus) * 100);

            if (confidence >= minConfidence - CANDIDATE_SPREAD) {
                candidates.push({
                    term: inflectedCandidate(run.run, term.term),
                    source: term.source,
                    confidence,
                    kind: scored.kind,
                });
            }
        }

        candidates.sort((a, b) => b.confidence - a.confidence);

        const best = candidates[0];
        if (!best || best.confidence < minConfidence) {
            return undefined;
        }

        const kind = best.kind;
        const top = candidates
            .filter((c) => c.kind === kind)
            .slice(0, MAX_CANDIDATES)
            .map(({ kind: _kind, ...candidate }) => candidate);

        return { heard: run.run, kind, candidates: top, best: top[0]!.confidence };
    }
}

/** Preserve a recognized Czech ending when comparing a heard form to a proposed base. */
export function inflectedCandidate(heard: string, proposed: string): string {
    const last = heard.split(/\s+/u).at(-1) ?? heard;
    const lower = last.toLowerCase();
    const target = (proposed.split(/[\s._-]+/u).at(-1) ?? proposed).toLowerCase();
    const endings = CZECH_ENDINGS.filter((suffix) => lower.endsWith(suffix) && lower.length - suffix.length >= 3);
    // A clipped "basky" can end in "-ky" or "-y". The supplied base "rebask" accounts for the k.
    const ending = endings.find((suffix) => target.endsWith(lower.slice(0, -suffix.length))) ?? endings[0];
    if (!ending || target.endsWith(ending)) {
        return proposed;
    }
    return similarityScore(phoneticKey(last.slice(0, -ending.length)), phoneticKey(target)) >= 0.5
        ? proposed + last.slice(-ending.length)
        : proposed;
}

export function termFixPattern(fix: TermFix): RegExp {
    if (!fix.heardStem || !fix.proposedStem) {
        return heardPattern(fix.heard);
    }
    const escaped = fix.heardStem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(${CZECH_ENDINGS.join("|")}|)(?![\\p{L}\\p{N}_])`, "giu");
}

export function termFixReplacement(fix: TermFix, ending?: string): string {
    return fix.heardStem && fix.proposedStem ? fix.proposedStem + (ending ?? "") : fix.replacement;
}

const MAX_EXAMPLES = 5;

function sentencesOf(text: string): string[] {
    return text.split(/(?<=[.?!…])\s+/u).filter((sentence) => sentence.trim());
}

/** Explicit meeting owners supply candidates; no implicit developer-tool glossary. */
export function scopedVocabulary(options: {
    dictionary?: VocabTerm[];
    context?: VocabTerm[];
    people?: string[];
    user?: VocabTerm[];
}): VocabTerm[] {
    return buildVocabulary([
        options.dictionary ?? [],
        options.context ?? [],
        options.user ?? [],
        (options.people ?? []).map((term) => ({ term, source: "participant" })),
    ]);
}

/** What one meeting offers every proposal: its vocabulary terms that were spoken, and how often each acronym stem was. */
export interface MeetingTerms {
    scoped: VocabTerm[];
    acronyms: Map<string, number>;
}

/** Reads the meeting's words once, so the proposals for many unknown words do not tokenize it again each. */
export function meetingTermsOf(entries: TranscriptEntry[], vocab: VocabTerm[]): MeetingTerms {
    const tokens = entries.flatMap((entry) => words(entry.text));
    const spoken = new Set(tokens.map((word) => word.toLowerCase()));
    const acronyms = new Map<string, number>();
    for (const token of tokens) {
        const stem = acronymStem(token);
        if (stem) {
            acronyms.set(stem, (acronyms.get(stem) ?? 0) + 1);
        }
    }
    const scoped = vocab.filter(({ term }) =>
        acronymStem(term) === term ? acronyms.has(term) : spoken.has(term.toLowerCase())
    );
    return { scoped, acronyms };
}

/**
 * A one-edit proposal uses scoped vocabulary or a stronger acronym spelling observed in this meeting, which
 * {@link meetingTermsOf} reads once for every proposal.
 */
export function candidatesInMeeting(meeting: MeetingTerms, heard: string): TermCandidate[] {
    const acronym = acronymStem(heard);
    const base = acronym ?? heard;
    const counts = meeting.acronyms;
    const observed = acronym
        ? [...counts]
              .filter(([term, count]) => term !== base && count > (counts.get(base) ?? 0) && count >= 2)
              .map(([term]) => ({ term, source: "meeting" }))
        : [];
    const oneEdit = (term: string) => {
        if (levenshteinDistance(base, term) === 1) {
            return true;
        }
        const differences = [...base].flatMap((letter, index) =>
            letter.toLowerCase() === term[index]?.toLowerCase() ? [] : [index]
        );
        return (
            base.length === term.length &&
            differences.length === 2 &&
            differences[1] === differences[0]! + 1 &&
            base[differences[0]!] === term[differences[1]!] &&
            base[differences[1]!] === term[differences[0]!]
        );
    };
    return buildVocabulary([meeting.scoped, observed])
        .filter((term) => (!acronym || counts.has(term.term)) && oneEdit(term.term))
        .map((term) => ({
            ...term,
            term: acronym ? term.term + heard.slice(acronym.length) : inflectedCandidate(heard, term.term),
            confidence: 80,
        }));
}

function isCzechSpeech(verdict: WordVerdict): boolean {
    return verdict.class === "dictionary" || verdict.class === "spoken";
}

function knownCzechForm(word: string, check: WordCheck): boolean {
    return (
        isCzechSpeech(check.verdict(word)) ||
        caseStems(word).some((stem) => isCzechSpeech(check.verdict(stem, { stemOf: word })))
    );
}

/** Known Czech forms stay as heard. Unknown acronyms need a spelling attested in the same meeting. */
export function allowsFuzzyTerm(word: string, check: WordCheck): boolean {
    return !acronymStem(word) && !knownCzechForm(word, check);
}

/** The sentence of `entries[index]` that holds `heard`, marked, with the sentence before and after it. */
function exampleAt(entries: TranscriptEntry[], index: number, heard: string): TermExample {
    const entry = entries[index]!;
    const sentences = sentencesOf(entry.text);
    const re = heardPattern(heard, "iu");
    const at = Math.max(
        0,
        sentences.findIndex((sentence) => re.test(sentence))
    );
    const before = at > 0 ? sentences[at - 1] : sentencesOf(entries[index - 1]?.text ?? "").at(-1);
    const after = at < sentences.length - 1 ? sentences[at + 1] : sentencesOf(entries[index + 1]?.text ?? "")[0];

    return {
        ...(entry.startSec !== undefined ? { atSec: entry.startSec } : {}),
        speaker: entry.speaker,
        ...(before ? { before } : {}),
        sentence: (sentences[at] ?? entry.text).replace(re, (match) => `==${match}==`),
        ...(after ? { after } : {}),
    };
}

/** A person's name ("Jana Nováková") that only the meeting's summary proposes; the summary often has the wrong case. */
function isSummaryName(candidate: TermCandidate | undefined): boolean {
    return candidate?.source === "summary" && /^\p{Lu}\p{Ll}+(?:\s+\p{Lu}\p{Ll}+)+$/u.test(candidate.term);
}

/** A word as the word check sees it: no sentence dot after it. */
function bareWord(token: string): string {
    return token.replace(/\.+$/u, "");
}

/**
 * The confidence a run needs to be a suspect, or undefined when it is ordinary speech. With a word check, a single
 * word is scored when no layer accepts it, and a longer run is speech when the dictionary knows every word of it.
 * A run with a Czech letter, or a single English word without a check, is speech.
 */
function requiredConfidence(run: RunKeys, minConfidence: number, wordCheck?: WordCheck): number | undefined {
    if (run.words > 1 && CZECH_COPULA.test(run.run.slice(run.run.lastIndexOf(" ") + 1))) {
        return undefined;
    }

    if (!wordCheck || run.words > 1) {
        // Czech words the dictionary knows, side by side ("jako skripty"), are speech; "chess benefit" is not.
        const czech =
            wordCheck !== undefined &&
            run.run.split(" ").every((word) => wordCheck.verdict(bareWord(word)).class === "dictionary");

        return czech || CZECH_LETTERS.test(run.run) || (run.words === 1 && isEnglishWord(run.run))
            ? undefined
            : minConfidence;
    }

    if (!allowsFuzzyTerm(bareWord(run.run), wordCheck)) {
        return undefined;
    }
    const verdict = wordCheck.verdict(bareWord(run.run));

    if (verdict.class === "unknown") {
        return minConfidence;
    }

    return undefined;
}

/**
 * Every 1 to 3 word run that is not already a vocabulary term but sounds like one. A run that is a
 * known term is skipped unless a longer proposal preserves it as a whole-word prefix.
 */
export function findSuspectTerms(options: {
    entries: TranscriptEntry[];
    vocab: VocabTerm[];
    /** Terms the meeting's summary uses; a candidate among them gets a small bonus. */
    context?: VocabTerm[];
    minConfidence?: number;
    /** Tells ordinary words from unknown ones, so a Czech word is scored only when no dictionary layer accepts it. */
    wordCheck?: WordCheck;
}): TermSuggestion[] {
    const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
    const context = new Set((options.context ?? []).map((t) => compact(t.term)));
    const index = new TermIndex(options.vocab, options.wordCheck);
    const cache = new Map<string, { known: boolean; scored?: Scored }>();
    const counts = new Map<string, { scored: Scored; occurrences: number; examples: TermExample[] }>();

    const lookup = (run: string) => {
        let hit = cache.get(run);

        if (!hit) {
            const keys = runKeys(run);
            const known = index.isKnown(keys);
            const needed = known ? undefined : requiredConfidence(keys, minConfidence, options.wordCheck);
            hit = { known, scored: needed === undefined ? undefined : index.score(keys, context, needed) };
            cache.set(run, hit);
        }

        return hit;
    };

    for (const [entryIndex, entry] of options.entries.entries()) {
        const tokens = words(entry.text);
        let i = 0;

        while (i < tokens.length) {
            let best: Scored | undefined;
            let knownLength = 0;

            for (let n = 1; n <= 3 && i + n <= tokens.length; n++) {
                const hit = lookup(tokens.slice(i, i + n).join(" "));

                if (hit.known) {
                    knownLength = n;
                    continue;
                }

                if (hit.scored && (!best || hit.scored.best >= best.best + LONGER_RUN_MARGIN)) {
                    best = hit.scored;
                }
            }

            if (knownLength > 0) {
                const prefix = `${tokens
                    .slice(i, i + knownLength)
                    .join(" ")
                    .toLowerCase()} `;
                if (
                    !best?.heard.toLowerCase().startsWith(prefix) ||
                    !best.candidates[0]?.term.toLowerCase().startsWith(prefix)
                ) {
                    i += knownLength;
                    continue;
                }

                best = {
                    ...best,
                    candidates: best.candidates.filter((candidate) => candidate.term.toLowerCase().startsWith(prefix)),
                };
            }

            if (!best) {
                i++;
                continue;
            }

            const key = best.heard.toLowerCase();
            const seen = counts.get(key);
            const examples = seen?.examples ?? [];

            if (examples.length < MAX_EXAMPLES) {
                examples.push(exampleAt(options.entries, entryIndex, best.heard));
            }

            counts.set(key, { scored: seen?.scored ?? best, occurrences: (seen?.occurrences ?? 0) + 1, examples });
            i += best.heard.split(" ").length;
        }
    }

    return [...counts.values()]
        .map(({ scored, occurrences, examples }) => ({
            heard: scored.heard,
            occurrences,
            examples,
            ...(isSummaryName(scored.candidates[0]) ? { needsConfirmation: true } : {}),
            kind: scored.kind,
            candidates: scored.candidates,
        }))
        .sort((a, b) => b.candidates[0]!.confidence - a.candidates[0]!.confidence || b.occurrences - a.occurrences);
}

export function foldWord(word: string): string {
    return word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * The heard words stay as said, so the term is no replacement for them: a code name from the meeting's documents
 * (`employeesOnly` for "employee only", `DocumentListItemDto`), whose meaning the document rules add after the words,
 * or another case of the same Czech word ("referenci" and "Reference", "sekcí" and "Sekce"). A glossary name with an
 * inner capital (`JavaScript`), a cut word ("katal" for "Katalog") and a casing fix ("jdz" for "JDZ") still replace.
 */
export function keepsHeardWords(heard: string, candidate: { term: string; source: string }): boolean {
    if (candidate.source === "context" && /\p{Ll}\p{Lu}|[._/]/u.test(candidate.term)) {
        return true;
    }

    const term = candidate.term;

    const [said, known] = [foldWord(heard), foldWord(term)];

    if (said.includes(" ") || known.includes(" ") || said === known) {
        return false;
    }

    let common = 0;

    while (common < said.length && said[common] === known[common]) {
        common += 1;
    }

    const shorter = Math.min(said.length, known.length);
    return common < shorter && common >= Math.max(4, shorter - 2) && Math.abs(said.length - known.length) <= 2;
}

/** Every distinct word of a transcript, without a sentence dot: what a word check should check in one batch. */
export function transcriptWords(entries: TranscriptEntry[]): Set<string> {
    return new Set(entries.flatMap((entry) => words(entry.text).map(bareWord)));
}

/** A word no layer of the word check accepts and no vocabulary term matches: maybe misheard, maybe a new term. */
export interface UnknownWord {
    heard: string;
    occurrences: number;
    examples: TermExample[];
    verdict: WordVerdict;
    /** The vocabulary terms it sounds closest to, all below the suspect threshold. */
    candidates: TermCandidate[];
}

/** An unknown word shorter than this is a stray syllable, unless it is in capitals ("OHP"). */
const UNKNOWN_MIN_LENGTH = 4;
/** The floor for the weak candidates of an unknown word. */
const WEAK_MIN = DEFAULT_MIN_CONFIDENCE - CANDIDATE_SPREAD;

/**
 * Every word the word check calls unknown that is not a vocabulary term (inflected or not) and not already a
 * suspect. Most-heard first.
 */
export function findUnknownWords(options: {
    entries: TranscriptEntry[];
    vocab: VocabTerm[];
    wordCheck: WordCheck;
    context?: VocabTerm[];
    /** Lower-case words already reported as suspects. */
    skip?: Set<string>;
}): UnknownWord[] {
    const context = new Set((options.context ?? []).map((t) => compact(t.term)));
    const index = new TermIndex(options.vocab);
    const found = new Map<string, UnknownWord>();
    let meeting: MeetingTerms | undefined;
    const near = (heard: string) => {
        meeting ??= meetingTermsOf(options.entries, options.vocab);
        return candidatesInMeeting(meeting, heard);
    };
    const passed = new Set<string>();

    for (const [entryIndex, entry] of options.entries.entries()) {
        for (const match of entry.text.matchAll(WORD_RE)) {
            const word = bareWord(match[0]);
            const key = word.toLowerCase();
            // Cut off mid-way: "teoreti‐ teoretický", "sché…".
            const cut = /^[\p{Pd}…]/u.test(entry.text.charAt(match.index + match[0].length));

            if (passed.has(key) || cut) {
                continue;
            }

            const seen = found.get(key);

            if (seen) {
                seen.occurrences++;

                if (seen.examples.length < MAX_EXAMPLES) {
                    seen.examples.push(exampleAt(options.entries, entryIndex, word));
                }

                continue;
            }

            const verdict = options.wordCheck.verdict(word);
            const keys = runKeys(word);
            const acronym = acronymStem(word);
            const short = word.length < UNKNOWN_MIN_LENGTH && !acronym;

            if (
                knownCzechForm(word, options.wordCheck) ||
                verdict.class !== "unknown" ||
                short ||
                options.skip?.has(key) ||
                index.isKnown(keys)
            ) {
                passed.add(key);
                continue;
            }

            const nearby = near(word);
            found.set(key, {
                heard: word,
                occurrences: 1,
                examples: [exampleAt(options.entries, entryIndex, word)],
                verdict,
                candidates: nearby.length
                    ? nearby
                    : acronym
                      ? []
                      : (index.score(keys, context, WEAK_MIN)?.candidates ?? []),
            });
        }
    }

    return [...found.values()].sort((a, b) => b.occurrences - a.occurrences || a.heard.localeCompare(b.heard));
}

/** The term part of a meeting's raw evidence: facts for an agent to judge, no confidence threshold of its own. */
export interface RawTermEvidence {
    wordCheck: { available: boolean; provider?: string; language?: string; reason?: string };
    vocabulary: VocabTerm[];
    /** Runs that sound like a vocabulary term, scored down to the weak-candidate floor, with each word's verdict. */
    runs: Array<TermSuggestion & { words: Array<{ word: string; verdict?: WordVerdict }> }>;
    unknown: UnknownWord[];
}

export function rawTermEvidence(options: {
    entries: TranscriptEntry[];
    vocab: VocabTerm[];
    context?: VocabTerm[];
    wordCheck?: WordCheck;
    /** Why the word check is off, when it is. */
    unavailable?: string;
}): RawTermEvidence {
    const { wordCheck } = options;
    const suspects = findSuspectTerms({
        entries: options.entries,
        vocab: options.vocab,
        context: options.context,
        minConfidence: WEAK_MIN,
        wordCheck,
    });

    return {
        wordCheck: wordCheck
            ? { available: true, provider: wordCheck.provider, language: wordCheck.language }
            : { available: false, ...(options.unavailable ? { reason: options.unavailable } : {}) },
        vocabulary: options.vocab,
        runs: suspects.map((suspect) => ({
            ...suspect,
            words: suspect.heard
                .split(" ")
                .map((word) => ({ word, ...(wordCheck ? { verdict: wordCheck.verdict(bareWord(word)) } : {}) })),
        })),
        unknown: wordCheck
            ? findUnknownWords({
                  entries: options.entries,
                  vocab: options.vocab,
                  wordCheck,
                  context: options.context,
                  skip: new Set(suspects.map((suspect) => suspect.heard.toLowerCase())),
              })
            : [],
    };
}

export interface TermFix {
    heard: string;
    replacement: string;
    /** Fix only the line that starts here (within half a second). Absent, every line. */
    atSec?: number;
    heardStem?: string;
    proposedStem?: string;
}

export const FIX_SEPARATOR = "::";

/** One `--fix-term` value for a heard word and its replacement. */
export function fixArg(heard: string, replacement: string): string {
    return `${heard}${FIX_SEPARATOR}${replacement}`;
}

/**
 * `--fix-term` values, one fix each: `heard::Replacement` (any replacement, so the caller decides),
 * a bare `heard` (its top candidate), or `all` (every non-inflected suspect at or above the threshold).
 */
export function selectFixes(specs: string[], suggestions: TermSuggestion[], minConfidence: number): TermFix[] {
    const byHeard = new Map(suggestions.map((s) => [s.heard.toLowerCase(), s]));

    return specs.flatMap((spec) => {
        if (spec === "all") {
            return suggestions
                .filter(
                    (s) => s.kind === "exact" && !s.needsConfirmation && s.candidates[0]!.confidence >= minConfidence
                )
                .map((s) => ({ heard: s.heard, replacement: s.candidates[0]!.term }));
        }

        const at = spec.indexOf(FIX_SEPARATOR);

        if (at >= 0) {
            const heard = spec.slice(0, at).trim();
            const replacement = spec.slice(at + FIX_SEPARATOR.length).trim();

            if (!heard || !replacement) {
                throw new Error(`--fix-term "${spec}": expected "heard${FIX_SEPARATOR}Replacement"`);
            }

            return [{ heard, replacement }];
        }

        const suggestion = byHeard.get(spec.toLowerCase());

        if (!suggestion) {
            throw new Error(
                `--fix-term "${spec}" is not among the suspect terms; name the replacement: "${fixArg(spec, "<replacement>")}"`
            );
        }

        return [{ heard: suggestion.heard, replacement: suggestion.candidates[0]!.term }];
    });
}

/** Replaces whole-word occurrences only, case-insensitively, keeping every other character. */
export function applyFixes(
    entries: TranscriptEntry[],
    fixes: TermFix[]
): { entries: TranscriptEntry[]; replaced: number } {
    let replaced = 0;
    const patterns = fixes.map((fix) => ({
        re: termFixPattern(fix),
        fix,
        atSec: fix.atSec,
    }));

    const next = entries.map((entry) => {
        let text = entry.text;

        for (const { re, fix, atSec } of patterns) {
            const elsewhere =
                atSec !== undefined &&
                (entry.startSec === undefined || Math.abs(entry.startSec - atSec) > LINE_AT_TOLERANCE_SEC);

            if (elsewhere) {
                continue;
            }

            text = text.replace(re, (_match, ending: string | undefined) => {
                replaced++;
                return termFixReplacement(fix, ending);
            });
        }

        return { ...entry, text };
    });

    return { entries: next, replaced };
}
