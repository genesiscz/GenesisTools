import { describe, expect, spyOn, test } from "bun:test";
import { UrlSource } from "@genesiscz/utils/ai/local/artifacts/sources/url";
import { ui } from "@genesiscz/utils/cli/ui";
import { findSuspectTerms, findUnknownWords, rawTermEvidence } from "@genesiscz/utils/transcribe/terms";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { CZECH } from "./cs";
import { ensureDownload } from "./downloads";
import { DEV_WORDS } from "./en";
import { macos } from "./spell/macos";
import type { SpellEngine } from "./spell/types";
import { createWordCheck, type WordCheck } from "./word-check";

function engine(words: string[], calls: string[][] = []): SpellEngine {
    const known = new Set(words);

    return {
        accepted: (asked) => {
            calls.push(asked);
            return new Set(asked.filter((word) => known.has(word)));
        },
        dispose: () => undefined,
    };
}

function check(options: { czech?: string[]; english?: string[]; counts?: Record<string, number> } = {}): WordCheck {
    return createWordCheck({
        provider: "test",
        language: "cs",
        rules: CZECH,
        engine: engine(options.czech ?? ["peníze", "jaký", "sdílím", "modelujeme", "kočka", "tady", "je", "fajn"]),
        loanEngine: engine(options.english ?? ["merge", "boolean"]),
        counts: new Map(Object.entries(options.counts ?? { bysme: 19635 })),
        loanWords: new Set(["backend", "ui"]),
    });
}

function entry(text: string, startSec = 0): TranscriptEntry {
    return { speaker: "Petr", startSec, text };
}

describe("word check", () => {
    test("a familiar software or business word can be inflected while a new name still needs review", () => {
        const words = createWordCheck({
            provider: "fixture",
            language: "cs",
            rules: CZECH,
            engine: engine([]),
            loanEngine: engine([]),
            counts: new Map(),
            loanWords: new Set(DEV_WORDS.map((word) => word.toLowerCase())),
        });
        for (const word of ["onboarding", "roadmapu", "roadmapy", "upsell", "LLM", "GPT", "copywritingu"]) {
            expect(words.verdict(word).class).toBe("loan");
        }
        for (const word of ["Zebblor", "TivQ", "roomvex"]) {
            expect(words.verdict(word).class).toBe("unknown");
        }
        words.dispose();
    });
    test("each layer accepts its kind of word and the rest stays unknown", () => {
        const words = check();
        const verdict = (word: string) => {
            const { class: kind, via } = words.verdict(word);
            return via ? `${kind} ${via}` : kind;
        };

        expect(verdict("peníze")).toBe("dictionary");
        expect(verdict("bysme")).toBe("spoken");
        expect(verdict("jakej")).toBe("spoken jaký");
        expect(verdict("Jakej")).toBe("spoken jaký");
        expect(verdict("vysdílím")).toBe("derived sdílím");
        expect(verdict("renamodelujeme")).toBe("derived modelujeme");
        expect(verdict("zamergovat")).toBe("loan merge");
        expect(verdict("backendový")).toBe("loan backend");
        expect(verdict("UIčko")).toBe("loan UI");
        expect(verdict("booleans")).toBe("loan boolean");
        expect(verdict("data.tile")).toBe("code");
        expect(verdict("40px")).toBe("code");
        expect(verdict("teoreti-")).toBe("fragment");
        // "ne" is no prefix the check strips: a misheard "nepeníze" must not pass as "peníze".
        expect(verdict("nepeníze")).toBe("unknown");
        expect(verdict("proklizuje")).toBe("unknown");
    });

    test("spoken loan endings compose without accepting an unknown or negated root", () => {
        const localCalls: string[][] = [];
        const loanCalls: string[][] = [];
        const tokens = ["widgetovejch", "zawidgetkovej", "florpkovej", "newidgetovejch"];
        const words = createWordCheck({
            provider: "test",
            language: "cs",
            rules: CZECH,
            engine: engine([], localCalls),
            loanEngine: engine(["widget"], loanCalls),
            counts: new Map(),
            loanWords: new Set(),
            words: tokens,
        });

        expect(words.verdict("widgetovejch")).toMatchObject({ class: "loan", via: "widget" });
        expect(words.verdict("zawidgetkovej")).toMatchObject({ class: "loan", via: "widget" });
        expect(words.verdict("florpkovej").class).toBe("unknown");
        expect(words.verdict("newidgetovejch").class).toBe("unknown");
        expect(localCalls).toHaveLength(1);
        expect(loanCalls).toHaveLength(1);
    });

    test("inflected acronym adjectives retain their known short root", () => {
        const calls: string[][] = [];
        const tokens = ["UIkovými", "UIkovejma", "UIkovýho", "UIkovýmu", "UIkovejch", "UIkovejm", "ZZkovejma"];
        const words = createWordCheck({
            provider: "test",
            language: "cs",
            rules: CZECH,
            engine: engine([]),
            loanEngine: engine([], calls),
            counts: new Map(),
            loanWords: new Set(["ui"]),
            words: tokens,
        });

        for (const token of tokens.slice(0, -1)) {
            expect(words.verdict(token)).toMatchObject({ class: "loan", via: "UI" });
        }

        expect(words.verdict("ZZkovejma").class).toBe("unknown");
        expect(calls).toHaveLength(1);
        expect(
            findUnknownWords({ entries: [entry(tokens.join(" "))], vocab: [], wordCheck: words }).map(
                (word) => word.heard
            )
        ).toEqual(["ZZkovejma"]);
    });

    test("right Czech forms by class pass, and misheard words of the same shape stay unknown", () => {
        const words = createWordCheck({
            provider: "test",
            language: "cs",
            rules: CZECH,
            engine: engine([
                "kliknout",
                "otazník",
                "nástěnka",
                "agenty",
                "obraz",
                "video",
                "kalibrovat",
                "nešlo",
                "ívat",
            ]),
            loanEngine: engine(["hate", "physio", "brand", "men", "nape", "ace"]),
            counts: new Map(),
            loanWords: new Set(),
        });
        const verdict = (word: string) => {
            const { class: kind, via } = words.verdict(word);
            return via ? `${kind} ${via}` : kind;
        };

        // A Czech prefix on a participle, an international prefix, a joined combining form.
        expect(verdict("předkliknutý")).toBe("derived kliknout");
        expect(verdict("subagenty")).toBe("derived agenty");
        expect(verdict("videoobraz")).toBe("derived obraz");
        // A diminutive and a noun of action on their base.
        expect(verdict("otazníčkem")).toBe("derived otazník");
        expect(verdict("nástěnečku")).toBe("derived nástěnka");
        expect(verdict("videjka")).toBe("derived video");
        expect(verdict("kalibraci")).toBe("derived kalibrovat");
        // A spoken compound demonstrative.
        expect(verdict("tydlencto")).toBe("spoken");
        expect(verdict("těhlectěch")).toBe("spoken");
        // An English word in Czech spelling, and the loan prefix "o".
        expect(verdict("hejtili")).toBe("loan hate");
        expect(verdict("fyzio")).toBe("loan physio");
        expect(verdict("obrandované")).toBe("loan brand");
        // The same shapes on a misheard word stay unknown.
        expect(verdict("vznešlo")).toBe("unknown");
        expect(verdict("zaobívat")).toBe("unknown");
        expect(verdict("menil")).toBe("unknown");
        expect(verdict("nejpe")).toBe("unknown");
        expect(verdict("ejce")).toBe("unknown");
        expect(verdict("přimluhá")).toBe("unknown");
        expect(verdict("těhlemka")).toBe("unknown");
        words.dispose();
    });

    test("a borrowed verb, a colloquial case and a spoken ending pass, and their misheard neighbours stay unknown", () => {
        const words = createWordCheck({
            provider: "test",
            language: "cs",
            rules: CZECH,
            engine: engine([
                "schéma",
                "migrovat",
                "mapovat",
                "klikat",
                "víkendový",
                "servisní",
                "ohýbal",
                "neohýbal",
                "neřeší",
                "složitěji",
                "sekcemi",
                "zub",
                "stále",
            ]),
            loanEngine: engine(["merge", "push", "steer", "bump", "review", "revert", "tool", "web"]),
            counts: new Map(),
            loanWords: new Set(DEV_WORDS.map((word) => word.toLowerCase())),
        });
        const classes = (list: string) =>
            Object.fromEntries(list.split(" ").map((word) => [word, words.verdict(word).class]));

        expect(
            new Set(
                Object.values(
                    classes(
                        "nepushujte zamergeováno nereviewnutý revertovalo steeruj bumplo toolík webař TypeScriptu Figmu"
                    )
                )
            )
        ).toEqual(new Set(["loan"]));
        expect(
            new Set(
                Object.values(
                    classes("schému schémy migrátor promapovává mapovacích klikatelný víkendovka meziservisní")
                )
            )
        ).toEqual(new Set(["derived"]));
        expect(new Set(Object.values(classes("nevohejbal neřešej složitějc sekcema")))).toEqual(new Set(["spoken"]));
        // A noun ending vouches only for an English stem, and "ne" only for an English verb.
        const wrong = "zubář ustálelo newebový čidech";
        expect(new Set(Object.values(classes(wrong)))).toEqual(new Set(["unknown"]));
        expect(
            findUnknownWords({ entries: [entry(wrong)], vocab: [], wordCheck: words })
                .map((word) => word.heard)
                .sort()
        ).toEqual(["newebový", "ustálelo", "zubář", "čidech"].sort());
        words.dispose();
    });

    test("a name written as one word passes when its parts are known and it is no plain pair of words", () => {
        const words = createWordCheck({
            provider: "test",
            language: "cs",
            rules: CZECH,
            engine: engine([]),
            loanEngine: engine(["Chat", "go", "high", "level", "AI", "blue", "cup", "ZQ"]),
            counts: new Map(),
            loanWords: new Set(["gpt", "crm"]),
        });

        expect(words.verdict("ChatGPT")).toMatchObject({ class: "loan", via: "Chat GPT" });
        expect(words.verdict("GoHighLevel")).toMatchObject({ class: "loan", via: "Go High Level" });
        expect(words.verdict("AICRM")).toMatchObject({ class: "loan", via: "AI CRM" });
        // A pair of plain words can be a misheard name; two acronyms need a known one.
        expect(words.verdict("BlueCup").class).toBe("unknown");
        expect(words.verdict("AIZQ").class).toBe("unknown");
        expect(words.verdict("ChatGPX").class).toBe("unknown");
        words.dispose();
    });

    test("the transcript's words go to the spell checker in one call", () => {
        const calls: string[][] = [];
        const words = createWordCheck({
            provider: "test",
            language: "cs",
            rules: CZECH,
            engine: engine(["kočka"], calls),
            counts: new Map(),
            loanWords: new Set(),
            words: ["kočka", "jakej", "zvrlk"],
        });

        expect(calls).toHaveLength(1);
        expect(words.verdict("kočka").class).toBe("dictionary");
        expect(words.verdict("zvrlk").class).toBe("unknown");
        expect(calls).toHaveLength(1);
    });
});

describe("findSuspectTerms with a word check", () => {
    test("a word with a Czech letter that no layer accepts is compared with the vocabulary", () => {
        const entries = [entry("Ten Zuštent je fajn.")];
        const vocab = [{ term: "Zustand", source: "glossary" }];

        expect(findSuspectTerms({ entries, vocab })).toEqual([]);
        expect(findSuspectTerms({ entries, vocab, wordCheck: check() }).map((s) => s.heard)).toEqual(["Zuštent"]);
    });

    test("a common word and a spoken form are speech even when they sound like a term", () => {
        const entries = [entry("To bysme dali na novou stránku.")];
        const vocab = [
            { term: "Biome", source: "glossary" },
            { term: "nova-3", source: "glossary" },
        ];
        const words = check({ czech: ["novou"], counts: { bysme: 19635, novou: 9000 } });

        expect(findSuspectTerms({ entries, vocab }).map((s) => s.heard)).toEqual(["bysme", "novou"]);
        expect(findSuspectTerms({ entries, vocab, wordCheck: words })).toEqual([]);
    });
});

describe("findSuspectTerms with a word check, longer runs", () => {
    test("a run of dictionary words is speech, a run with a foreign word is still compared", () => {
        const entries = [entry("Je to jako skripty a ten chess benefit.")];
        const vocab = [
            { term: "JavaScript", source: "glossary" },
            { term: "čez benefit", source: "dictionary" },
        ];
        const words = check({ czech: ["Je", "to", "jako", "skripty", "a", "ten", "benefit"] });

        expect(findSuspectTerms({ entries, vocab }).map((s) => s.heard)).toEqual(["chess benefit", "jako skripty"]);
        expect(findSuspectTerms({ entries, vocab, wordCheck: words }).map((s) => s.heard)).toEqual(["chess benefit"]);
    });
});

describe("findUnknownWords", () => {
    test("lists a word no layer accepts, and skips inflected terms, code, cut words and suspects", () => {
        const entries = [entry("Pak to proklizuje do Figmy a data.tile, teoreti- teoreti… a Zuštent.", 12)];
        const vocab = [{ term: "Figma", source: "glossary" }];
        const unknown = findUnknownWords({ entries, vocab, wordCheck: check(), skip: new Set(["zuštent"]) });

        expect(unknown.map((word) => word.heard)).toEqual(["proklizuje"]);
        expect(unknown[0]!.examples[0]).toMatchObject({
            atSec: 12,
            sentence: expect.stringContaining("==proklizuje=="),
        });
    });

    test("the raw term evidence carries each word's verdict and the unknown words", () => {
        const raw = rawTermEvidence({
            entries: [entry("Ten Zuštent a proklizuje.")],
            vocab: [{ term: "Zustand", source: "glossary" }],
            wordCheck: check(),
        });

        expect(raw.wordCheck).toEqual({ available: true, provider: "test", language: "cs" });
        expect(raw.runs.map((run) => run.words)).toEqual([
            [{ word: "Zuštent", verdict: { class: "unknown", count: 0 } }],
        ]);
        expect(raw.unknown.map((word) => word.heard)).toEqual(["proklizuje"]);
        expect(rawTermEvidence({ entries: [], vocab: [], unavailable: "no network" }).wordCheck).toEqual({
            available: false,
            reason: "no network",
        });
    });
});

describe.skipIf(process.platform !== "darwin")("macos spell checker", () => {
    test("a batch after a misspelled word still checks every later word", async () => {
        const english = await macos.open("en");

        expect([...english.accepted(["house", "housse", "garden", "xqzvw", "tree"])].sort()).toEqual([
            "garden",
            "house",
            "tree",
        ]);
    });

    test("words the checker skips (a capital inside, digits) are never vouched for", async () => {
        const english = await macos.open("en");

        expect([...english.accepted(["DTLe", "OHP", "a1b2", "house"])]).toEqual(["house"]);
    });
});

describe("a first download (R2-MC2)", () => {
    test("says one short line per file; the URL and the licence details go to the day log only", async () => {
        const fetched = spyOn(UrlSource.prototype, "ensure").mockResolvedValue({ path: "/fake/cs.dic", cached: false });
        const lines: string[] = [];
        const dim = spyOn(ui, "dim").mockImplementation((line: string) => {
            lines.push(line);
        });

        try {
            await ensureDownload({
                file: `r2-mc2-${process.pid}/cs.dic`,
                url: "https://example.com/cs.dic",
                sha256: "0".repeat(64),
                license: "GPL-2.0",
            });
        } finally {
            fetched.mockRestore();
            dim.mockRestore();
        }

        expect(lines).toEqual(["Downloading cs.dic for the word check (GPL-2.0); only this once."]);
    });
});
