import { describe, expect, test } from "bun:test";
import type { WordCheck } from "./languages/word-check";
import {
    applyFixes,
    candidatesInMeeting,
    findSuspectTerms,
    findUnknownWords,
    meetingTermsOf,
    SoundMatcher,
    scopedVocabulary,
} from "./terms";

const entry = (text: string) => ({ speaker: "Alice", startSec: 0, text });
const check: WordCheck = {
    provider: "fixture",
    language: "cs",
    verdict: (word) => ({
        class: ["komentu", "cloudu"].includes(word.toLowerCase()) ? "dictionary" : "unknown",
        count: 1,
    }),
    dispose() {},
};

describe("meeting term regressions", () => {
    test("SoundMatcher scores written words against a heard run as the vocabulary match does", () => {
        const matcher = new SoundMatcher();

        expect(matcher.score("ContentRows", "ContentRows")).toBe(100);
        // A Czech ending, a k for a c and an ou for a w still sound like the written term, one word or two.
        expect(matcher.score("gitlabu", "GitLab")).toBeGreaterThanOrEqual(90);
        expect(matcher.score("kontentrouz", "ContentRows")).toBeGreaterThanOrEqual(70);
        expect(matcher.score("content rose", "ContentRows")).toBeGreaterThanOrEqual(80);
        // Another first sound, or more heard words than the written term has parts, is no match at all.
        expect(matcher.score("payments", "ContentRows")).toBeUndefined();
        expect(matcher.score("content rows here", "ContentRows")).toBeUndefined();
    });

    test("the second matcher reaches a word misheard at a first sound people confuse, and nothing else", () => {
        const matcher = new SoundMatcher();

        // A Czech č or ch for the c of an acronym, and a voiced g for a k: the other sounds carry the match, scored lower
        // than the same words with the right first sound, and still over the screen lines' floor of 60.
        expect(matcher.scoreOtherStart("ČNApi", "con.api")).toBeGreaterThanOrEqual(70);
        expect(matcher.scoreOtherStart("CHNAPI", "con-api")).toBeGreaterThanOrEqual(70);
        expect(matcher.scoreOtherStart("gontentrouz", "ContentRows")).toBeGreaterThanOrEqual(60);
        expect(matcher.scoreOtherStart("gontentrouz", "ContentRows")).toBeLessThan(
            matcher.score("kontentrouz", "ContentRows") ?? 0
        );
        // The same first sound is the first matcher's; the c rule's k and s are no mishearing (CMS, comes).
        expect(matcher.scoreOtherStart("kontentrouz", "ContentRows")).toBeUndefined();
        expect(matcher.scoreOtherStart("CMS", "comes")).toBeUndefined();
        // A first sound nobody confuses, a written form of two words, and a short written word stay unmatched.
        expect(matcher.scoreOtherStart("montentrouz", "ContentRows")).toBeUndefined();
        expect(matcher.scoreOtherStart("gontentrouz", "the ContentRows")).toBeUndefined();
        expect(matcher.scoreOtherStart("gita", "kita")).toBeUndefined();
    });

    test("a zero phonetic threshold still needs a vocabulary candidate", () => {
        expect(findSuspectTerms({ entries: [entry("zelnworp")], vocab: [], minConfidence: 0 })).toEqual([]);
    });

    test("automatic terms: a Czech verb at the end of a run stays a separate word", () => {
        const vocab = [
            { term: "Zeln.Bylox", source: "dictionary" },
            { term: "Zeln.Plaver", source: "dictionary" },
        ];
        const entries = [entry("Zeln bylo"), entry("Zeln plave")];
        const wordCheck: WordCheck = {
            ...check,
            verdict: (word) => ({ class: word === "plave" ? "dictionary" : "unknown", count: 0 }),
        };
        expect(findSuspectTerms({ entries, vocab, wordCheck }).map((item) => item.heard)).toEqual([]);
        expect(findSuspectTerms({ entries: [entries[0]!], vocab })).toEqual([]);
    });

    test("automatic terms: an extra capital is an acronym edit and a Czech suffix is evidence for its stem", () => {
        const vocab = [{ term: "VQT", source: "dictionary" }];
        const suggest = (text: string) => findUnknownWords({ entries: [entry(text)], vocab, wordCheck: check });
        const found = suggest("VQTu. VQTK VQTK.");
        expect(found.find((item) => item.heard === "VQTK")?.candidates[0]).toMatchObject({
            term: "VQT",
            confidence: 80,
        });
        expect(found.some((item) => item.heard === "VQTu")).toBe(false);
        expect(suggest("VQTK")[0]?.candidates).toEqual([]);
        expect(suggest("vqt VQTK")[0]?.candidates).toEqual([]);
    });

    test("Czech verbs cannot be glued to framework vocabulary", () => {
        expect(
            findSuspectTerms({
                entries: [entry("feature next je test")],
                vocab: [{ term: "Next.js", source: "context" }],
            }).map((item) => item.heard)
        ).not.toContain("next je");
    });

    test("known Czech words keep their language even when rare", () => {
        expect(
            findSuspectTerms({
                entries: [entry("do komentu a cloudu")],
                vocab: [
                    { term: "comments", source: "context" },
                    { term: "Claude", source: "context" },
                ],
                wordCheck: check,
            })
        ).toEqual([]);
    });

    test("a proposed loan phrase keeps its Czech plural ending", () => {
        const found = findSuspectTerms({
            entries: [entry("merge questy")],
            vocab: [{ term: "merge request", source: "context" }],
        });
        expect(found[0]?.candidates[0]?.term).toBe("merge requesty");
    });

    test("a phrase heard once is caught, and a term that was heard right takes no word beside it", () => {
        const vocab = ["merge request", "TanStack", "ALL / ORG"].map((term) => ({ term, source: "dictionary" }));
        const found = (text: string) =>
            findSuspectTerms({ entries: [entry(text)], vocab, wordCheck: check }).map((one) => [
                one.heard,
                one.candidates[0]?.term,
                one.occurrences,
            ]);

        expect(found("merge questy")).toEqual([["merge questy", "merge requesty", 1]]);
        // The two words of "ten TanStack" sound like "Tan" and "Stack", and "a" like "ALL".
        expect(found("ten TanStack")).toEqual([]);
        expect(found("a ORG")).toEqual([]);
    });

    test("one explicit stem fix preserves five endings and rejects unrelated longer words", () => {
        const fix = {
            heard: "i na browser",
            replacement: "in-app browser",
            heardStem: "i na browser",
            proposedStem: "in-app browser",
        };
        const result = applyFixes(
            [entry("i na browser, i na browsera, i na browseru, i na browsery, i na browserem; i na browserovéx")],
            [fix]
        );
        expect(result.replaced).toBe(5);
        expect(result.entries[0]?.text).toBe(
            "in-app browser, in-app browsera, in-app browseru, in-app browsery, in-app browserem; i na browserovéx"
        );
    });

    test("an unknown acronym needs a correctly spoken meeting acronym", () => {
        const vocab = [{ term: "UAT", source: "context" }];
        const found = findUnknownWords({ entries: [entry("UAT a UAD a UADu")], vocab, wordCheck: check });
        expect(found.find((item) => item.heard === "UAD")?.candidates[0]).toMatchObject({
            term: "UAT",
            confidence: 80,
        });
        expect(found.find((item) => item.heard === "UADu")?.candidates[0]).toMatchObject({
            term: "UATu",
            confidence: 80,
        });
        expect(findUnknownWords({ entries: [entry("UAD")], vocab, wordCheck: check })[0]?.candidates).toEqual([]);
    });
});

test("scoped vocabulary contains only supplied meeting owners", () => {
    expect(scopedVocabulary({})).toEqual([]);
    expect(
        scopedVocabulary({ context: [{ term: "Maven", source: "context" }], people: ["Alice"] }).map(
            (item) => item.term
        )
    ).toEqual(["Maven", "Alice"]);
});

test("a one-edit unknown term gets the form spoken correctly in the same meeting", () => {
    const unknown: WordCheck = { ...check, verdict: () => ({ class: "unknown", count: 0 }) };
    const found = findUnknownWords({
        entries: [entry("Zephyr Zephxr")],
        vocab: [{ term: "Zephyr", source: "context" }],
        wordCheck: unknown,
    });
    expect(found.find((item) => item.heard === "Zephxr")?.candidates[0]).toMatchObject({
        term: "Zephyr",
        confidence: 80,
    });
});

test("an inflected known Czech stem produces no unknown item", () => {
    const known: WordCheck = {
        ...check,
        verdict: (word) => ({ class: word === "widget" ? "dictionary" : "unknown", count: 1 }),
    };
    expect(findUnknownWords({ entries: [entry("widgetem")], vocab: [], wordCheck: known })).toEqual([]);
});

test("observed acronym spellings are meeting scoped and preserve the ending", () => {
    const unknown: WordCheck = { ...check, verdict: () => ({ class: "unknown", count: 0 }) };
    const found = findUnknownWords({ entries: [entry("XYZ XYZ XYZko XYYku")], vocab: [], wordCheck: unknown });
    expect(found.find((item) => item.heard === "XYYku")?.candidates[0]).toMatchObject({
        term: "XYZku",
        confidence: 80,
    });
    expect(found.find((item) => item.heard === "XYZ")?.candidates).toEqual([]);
    expect(findUnknownWords({ entries: [entry("XYYku")], vocab: [], wordCheck: unknown })[0]?.candidates).toEqual([]);
});

test("the meeting is read once for every proposal, and a proposal from it equals one read for itself", () => {
    const entries = [entry("XYZ XYZ XYZko XYYku"), entry("Mluvili jsme o Kubernetes.")];
    const vocab = [{ term: "Kubernetes", source: "dictionary" }];
    const meeting = meetingTermsOf(entries, vocab);

    expect(meeting.acronyms).toEqual(
        new Map([
            ["XYZ", 3],
            ["XYY", 1],
        ])
    );
    expect(meeting.scoped.map((term) => term.term)).toEqual(["Kubernetes"]);

    for (const heard of ["XYYku", "Kubernetis", "XYZ"]) {
        expect(candidatesInMeeting(meeting, heard)).toEqual(candidatesInMeeting(meetingTermsOf(entries, vocab), heard));
    }
});
