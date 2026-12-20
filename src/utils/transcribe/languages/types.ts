import type { Download } from "./downloads";

/** What the word check knows about one language beyond its spelling dictionary. */
export interface LanguageRules {
    code: string;
    /** The language loan words come from; their stems are checked in it. */
    loanLanguage?: string;
    /** Words as people say them, one "word count" per line: the spoken forms a dictionary lacks. */
    wordList?: Download;
    /** The written forms a spoken word may stand for, the word itself not included. */
    writtenForms(word: string): string[];
    /** The words left once a prefix of the language is gone; a known one makes the word a derived form. */
    prefixedRoots(word: string): string[];
    /** The base words a derivational ending stands on (a diminutive, a participle); a known one makes it derived. */
    suffixRoots?(word: string): string[];
    /** Spoken words of a closed class that no word list holds in all their spellings (a compound pronoun). */
    spokenPattern?: RegExp;
    /** The stems a loan word may have once its prefix and ending are gone. */
    loanStems(word: string): string[];
    /** How a stem spelled the local way is spelled in the loan language ("hejt" is "hate"); checked there only. */
    loanSpellings?(stem: string): string[];
}
