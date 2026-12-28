import { CZECH } from "./cs";
import { ensureDownload } from "./downloads";
import { DEV_WORDS } from "./en";
import {
    DEFAULT_SPELL_PROVIDER,
    SPELL_PROVIDERS,
    type SpellEngine,
    type SpellProvider,
    type SpellProviderId,
} from "./spell";
import type { LanguageRules } from "./types";

/** Every language the word check knows. A new one is a file in this folder plus a line here. */
export const LANGUAGES: Record<string, LanguageRules> = { cs: CZECH };
/** Words of a loan language that its dictionary lacks. */
const LOAN_WORDS: Record<string, readonly string[]> = { en: DEV_WORDS };

/**
 * How the word check classed a word. `dictionary`: the spell checker knows it. `spoken`: people say it (the
 * spoken word list, or a written form the dictionary knows). `derived`: a prefix on a known word ("vysdílím").
 * `loan`: an English word, bare or with a Czech prefix and ending. `code`: a name or number from a screen
 * ("data.tile", "40px"). `fragment`: a word cut off mid-way ("teoreti-"). `unknown`: no layer accepts it.
 */
export type WordClass = "dictionary" | "spoken" | "derived" | "loan" | "code" | "fragment" | "unknown";

export interface WordVerdict {
    class: WordClass;
    /** Occurrences in the spoken word list; 0 below SPOKEN_MIN or without a list. */
    count: number;
    /** The written form a spoken word stands for, or the English stem of a loan word. */
    via?: string;
}

export interface WordCheck {
    readonly provider: string;
    readonly language: string;
    /**
     * `stemOf` marks `word` as a stem or root of that word: it is checked in the languages of that word only, so no
     * other language of the meeting vouches for a form that was never heard.
     */
    verdict(word: string, options?: { stemOf?: string }): WordVerdict;
    dispose(): void;
}

export type WordCheckResult = { available: true; check: WordCheck } | { available: false; reason: string };

/** A word said this often in the subtitles is speech, even when no dictionary has it ("jakej" 6,586, "nepeníze" 2). */
export const SPOKEN_MIN = 5;

const wordLists = new Map<string, Map<string, number>>();

/** The counts at or above SPOKEN_MIN, by lower-case word. */
async function wordCounts(rules: LanguageRules): Promise<Map<string, number>> {
    if (!rules.wordList) {
        return new Map();
    }

    const cached = wordLists.get(rules.code);

    if (cached) {
        return cached;
    }

    const text = await Bun.file(await ensureDownload(rules.wordList)).text();
    const counts = new Map<string, number>();
    let start = 0;

    while (start < text.length) {
        const newline = text.indexOf("\n", start);
        const end = newline < 0 ? text.length : newline;
        const space = text.lastIndexOf(" ", end);

        if (space > start) {
            const count = Number(text.slice(space + 1, end));

            if (count >= SPOKEN_MIN) {
                counts.set(text.slice(start, space), count);
            }
        }

        start = end + 1;
    }

    wordLists.set(rules.code, counts);

    return counts;
}

export interface WordCheckParts {
    provider: string;
    language: string;
    rules: LanguageRules;
    engine: SpellEngine;
    loanEngine?: SpellEngine;
    counts: Map<string, number>;
    /** Lower-case loan words no engine knows: developer words and the meeting's own terms. */
    loanWords: Set<string>;
}

class LayeredWordCheck implements WordCheck {
    readonly provider: string;
    readonly language: string;
    private readonly rules: LanguageRules;
    private readonly engine: SpellEngine;
    private readonly loanEngine?: SpellEngine;
    private readonly counts: Map<string, number>;
    private readonly loanWords: Set<string>;
    private readonly verdicts = new Map<string, WordVerdict>();
    private readonly known = new Map<string, boolean>();
    private readonly loanKnown = new Map<string, boolean>();

    constructor(parts: WordCheckParts) {
        this.provider = parts.provider;
        this.language = parts.language;
        this.rules = parts.rules;
        this.engine = parts.engine;
        this.loanEngine = parts.loanEngine;
        this.counts = parts.counts;
        this.loanWords = parts.loanWords;
    }

    /** One spell checker call for every form of `words`, so a batch engine (macos) is not called per word. */
    prime(words: Iterable<string>): void {
        const forms = new Set<string>();
        const stems = new Set<string>();

        for (const word of words) {
            forms.add(word);

            for (const form of this.rules.writtenForms(word)) {
                forms.add(form);
            }

            for (const root of derivedRoots(word, this.rules)) {
                forms.add(root);

                for (const form of this.rules.writtenForms(root)) {
                    forms.add(form);
                }
            }

            for (const stem of loanForms(word, this.rules)) {
                stems.add(stem);
            }

            for (const part of nameSplits(word).flatMap((split) => split.parts)) {
                stems.add(part);
                stems.add(part.toLowerCase());
            }
        }

        ask(this.engine, this.known, forms);

        if (this.loanEngine) {
            ask(this.loanEngine, this.loanKnown, stems);
        }
    }

    verdict(word: string): WordVerdict {
        const cached = this.verdicts.get(word);

        if (cached) {
            return cached;
        }

        const verdict = this.classify(word);
        this.verdicts.set(word, verdict);

        return verdict;
    }

    private classify(word: string): WordVerdict {
        const count = this.counts.get(word.toLowerCase()) ?? 0;

        if (word.endsWith("-")) {
            return { class: "fragment", count };
        }

        if (/[\d_/]|\p{L}\.\p{L}/u.test(word)) {
            return { class: "code", count };
        }

        if (accepts(this.engine, this.known, word)) {
            return { class: "dictionary", count };
        }

        if (count > 0 || this.rules.spokenPattern?.test(word.toLowerCase())) {
            return { class: "spoken", count };
        }

        const written = this.rules
            .writtenForms(word)
            .find((form) => accepts(this.engine, this.known, form) || this.counts.has(form));

        if (written) {
            return { class: "spoken", count, via: written };
        }

        const root = derivedRoots(word, this.rules).find(
            (candidate) =>
                accepts(this.engine, this.known, candidate) ||
                this.counts.has(candidate) ||
                this.rules.writtenForms(candidate).some((form) => accepts(this.engine, this.known, form))
        );

        if (root) {
            return { class: "derived", count, via: root };
        }

        const loanEngine = this.loanEngine;

        if (loanEngine) {
            const stem = loanForms(word, this.rules).find(
                (candidate) =>
                    this.loanWords.has(candidate.toLowerCase()) || accepts(loanEngine, this.loanKnown, candidate)
            );

            if (stem) {
                return { class: "loan", count, via: stem };
            }

            const known = (part: string) =>
                this.loanWords.has(part.toLowerCase()) ||
                accepts(loanEngine, this.loanKnown, part) ||
                accepts(loanEngine, this.loanKnown, part.toLowerCase());
            const familiar = (part: string) => this.loanWords.has(part.toLowerCase());
            const name = nameSplits(word).find(
                (split) =>
                    split.parts.every(known) &&
                    (split.acronyms
                        ? split.parts.some(familiar)
                        : split.parts.length >= NAME_PARTS_ALONE ||
                          split.parts.some((part) => familiar(part) || /^\p{Lu}{2,}$/u.test(part)))
            );

            if (name) {
                return { class: "loan", count, via: name.parts.join(" ") };
            }
        }

        return { class: "unknown", count };
    }

    dispose(): void {
        this.engine.dispose();
        this.loanEngine?.dispose();
    }
}

/** The bases a derived word stands on: its prefix gone, its derivational ending gone, or both ("předkliknutý"). */
function derivedRoots(word: string, rules: LanguageRules): string[] {
    const prefixed = rules.prefixedRoots(word);
    const suffixRoots = rules.suffixRoots ?? (() => []);

    return [...new Set([...prefixed, ...suffixRoots(word), ...prefixed.flatMap(suffixRoots)])];
}

/** A part of a name compound shorter than this ("Q" in "TivQ") is no word of its own. */
const NAME_PART_MIN = 2;
/** A name of this many known words needs no acronym inside it ("GoHighLevel", "getAllCases"). */
const NAME_PARTS_ALONE = 3;

/**
 * The ways a product name written as one word may split into words: at each capital inside it ("ChatGPT" is "Chat
 * GPT", "GoHighLevel" is "Go High Level"), or an acronym into two acronyms ("AICRM" is "AI CRM"). The name counts as
 * known when every part is a known English word and the name is no plain pair of words: it holds an acronym or a
 * developer or meeting word ("ChatGPT", "CoreML"; for two acronyms one of them), or three words or more. A pair of
 * plain words is still asked: the engine writes a misheard name that way too ("WhatApp" for "WhatsApp"). Any other
 * name ("TivQ", "Zebblor") still needs review.
 */
function nameSplits(word: string): Array<{ parts: string[]; acronyms: boolean }> {
    if (/^\p{Lu}{4,}$/u.test(word)) {
        return Array.from({ length: word.length - 2 * NAME_PART_MIN + 1 }, (_, at) => ({
            parts: [word.slice(0, at + NAME_PART_MIN), word.slice(at + NAME_PART_MIN)],
            acronyms: true,
        }));
    }

    if (!/^\p{L}+$/u.test(word) || !/\p{Ll}\p{Lu}/u.test(word)) {
        return [];
    }

    const parts = word.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+/gu) ?? [];
    return parts.join("") === word && parts.every((part) => part.length >= NAME_PART_MIN)
        ? [{ parts, acronyms: false }]
        : [];
}

/** Spoken endings can wrap a borrowed-word ending; prime and classify exactly the same candidates. */
function loanForms(word: string, rules: LanguageRules): string[] {
    const stems = [word, ...rules.writtenForms(word)].flatMap((form) => [form, ...rules.loanStems(form)]);
    return [...new Set([...stems, ...stems.flatMap((stem) => rules.loanSpellings?.(stem) ?? [])])];
}

function ask(engine: SpellEngine, cache: Map<string, boolean>, words: Iterable<string>): void {
    const fresh = [...words].filter((word) => !cache.has(word));

    if (fresh.length === 0) {
        return;
    }

    const accepted = engine.accepted(fresh);

    for (const word of fresh) {
        cache.set(word, accepted.has(word));
    }
}

function accepts(engine: SpellEngine, cache: Map<string, boolean>, word: string): boolean {
    ask(engine, cache, [word]);

    return cache.get(word) ?? false;
}

/** A word check over engines that are already open; `words` are checked in one batch. */
export function createWordCheck(parts: WordCheckParts & { words?: Iterable<string> }): WordCheck {
    const check = new LayeredWordCheck(parts);

    if (parts.words) {
        check.prime(parts.words);
    }

    return check;
}

/**
 * The word check for `language`: the provider's dictionary, then the spoken word list and the spoken-form rules,
 * then English stems for loan words. Not available on a system or for a language the provider lacks, or when a
 * download fails; the reason says which, so the caller can run without it. `words` are checked in one batch;
 * `terms` (the meeting's vocabulary) count as loan words.
 */
export async function openWordCheck(options: {
    language?: string;
    provider?: SpellProviderId;
    words?: Iterable<string>;
    terms?: Iterable<string>;
}): Promise<WordCheckResult> {
    const language = options.language ?? "cs";
    const rules = LANGUAGES[language];
    const provider: SpellProvider = SPELL_PROVIDERS[options.provider ?? DEFAULT_SPELL_PROVIDER];

    if (!rules) {
        return { available: false, reason: `the word check has no rules for "${language}"` };
    }

    const reason = provider.unavailable(language) ?? (rules.loanLanguage && provider.unavailable(rules.loanLanguage));

    if (reason) {
        return { available: false, reason };
    }

    try {
        const engine = await provider.open(language);
        const loanEngine = rules.loanLanguage ? await provider.open(rules.loanLanguage) : undefined;
        const loanWords = new Set(
            [...(LOAN_WORDS[rules.loanLanguage ?? ""] ?? []), ...(options.terms ?? [])].map((word) =>
                word.toLowerCase()
            )
        );
        const check = createWordCheck({
            provider: provider.id,
            language,
            rules,
            engine,
            loanEngine,
            counts: await wordCounts(rules),
            loanWords,
            words: options.words,
        });

        return { available: true, check };
    } catch (err) {
        return {
            available: false,
            reason: `${provider.id} failed: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
}
