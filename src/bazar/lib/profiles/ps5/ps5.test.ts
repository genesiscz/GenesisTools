import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, explainClassification, ladderFingerprint } from "@app/bazar/lib/profiles/engine";
import { PS5_CLASSES, type Ps5Class, ps5Profile } from "@app/bazar/lib/profiles/ps5/profile";
import { fold, foldWithMap, quoteSpan } from "@app/bazar/lib/profiles/text";
import type { ClassifierInput, ProductProfile } from "@app/bazar/lib/profiles/types";
import type { Price } from "@app/bazar/lib/types";
import { SafeJSON } from "@genesiscz/utils/json";

/** Bump together with ps5Profile.version whenever fold, tiers or flags change. */
const PINNED = { version: 8, fingerprint: "843631fefcda6c26dce8bb2d699fd06a24d29fe679c3cdf16823eafbd18411f1" };

interface CorpusRow {
    source: string;
    title: string;
    price: Price;
    expected: Ps5Class;
    /** Omitted: not checked. null: the row must have no likely class. */
    likely?: Ps5Class | null;
    flags?: string[];
    description?: string;
    descriptionComplete?: boolean;
    attributes?: Record<string, string>;
    note?: string;
}

function isPs5Class(value: unknown): value is Ps5Class {
    return typeof value === "string" && PS5_CLASSES.some((cls) => cls === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

const PRICE_KINDS: readonly string[] = ["exact", "agreement", "in_text", "offer", "free", "auction_bid", "unknown"];

function isPrice(value: unknown): value is Price {
    if (!isRecord(value) || typeof value.kind !== "string" || !PRICE_KINDS.includes(value.kind)) {
        return false;
    }

    return (value.kind !== "exact" && value.kind !== "auction_bid") || typeof value.czk === "number";
}

function stringRecord(value: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};

    for (const [key, inner] of Object.entries(value)) {
        if (typeof inner === "string") {
            out[key] = inner;
        }
    }

    return out;
}

function toRow(value: unknown, line: number): CorpusRow {
    if (
        !isRecord(value) ||
        typeof value.source !== "string" ||
        typeof value.title !== "string" ||
        !isPs5Class(value.expected) ||
        !isPrice(value.price)
    ) {
        throw new Error(`corpus line ${line} is not a row`);
    }

    if (value.likely !== undefined && value.likely !== null && !isPs5Class(value.likely)) {
        throw new Error(`corpus line ${line} has an unknown likely class`);
    }

    if (value.flags !== undefined && !isStringArray(value.flags)) {
        throw new Error(`corpus line ${line} has flags that are not an array of strings`);
    }

    return {
        source: value.source,
        title: value.title,
        price: value.price,
        expected: value.expected,
        likely: value.likely === null || isPs5Class(value.likely) ? value.likely : undefined,
        flags: isStringArray(value.flags) ? value.flags : undefined,
        description: typeof value.description === "string" ? value.description : undefined,
        descriptionComplete: value.descriptionComplete === true,
        attributes: isRecord(value.attributes) ? stringRecord(value.attributes) : undefined,
    };
}

function loadCorpus(): CorpusRow[] {
    const text = readFileSync(join(import.meta.dir, "corpus.jsonl"), "utf8");
    return text
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line, index) => toRow(SafeJSON.parse(line, { strict: true }), index + 1));
}

function inputOf(row: CorpusRow): ClassifierInput {
    return {
        title: row.title,
        description: row.description ?? null,
        descriptionComplete: row.descriptionComplete ?? false,
        attributes: row.attributes ?? {},
        price: row.price,
    };
}

/** A listing with no attributes and no price; a description counts as complete unless the test says otherwise. */
function textInput(input: { title: string; description?: string; descriptionComplete?: boolean }): ClassifierInput {
    return {
        title: input.title,
        description: input.description ?? null,
        descriptionComplete: input.descriptionComplete ?? input.description !== undefined,
        attributes: {},
        price: { kind: "agreement" },
    };
}

/** A Pro that is missed (also as ps5_unknown) or a non-Pro labelled Pro. */
function isTargetError(expected: Ps5Class, actual: Ps5Class): boolean {
    return (expected === "ps5_pro") !== (actual === "ps5_pro");
}

/** The corpus size the baseline below was measured on: a lost or added row must update it on purpose. */
const CORPUS_ROWS = 612;

describe("ps5 profile corpus", () => {
    const corpus = loadCorpus();

    it("labels every real title as the corpus expects, with zero target-class errors", () => {
        const mismatches: string[] = [];
        const targetErrors: string[] = [];
        const confusion = new Map<string, number>();
        let agreed = 0;

        for (const row of corpus) {
            const result = classify(ps5Profile, inputOf(row));
            const key = `${row.expected} -> ${result.class}`;
            confusion.set(key, (confusion.get(key) ?? 0) + 1);
            const problems: string[] = [];

            if (result.class !== row.expected) {
                problems.push(`class ${result.class} (rule ${result.ruleId})`);
            }

            if (row.likely !== undefined && result.likely !== row.likely) {
                problems.push(`likely ${result.likely ?? "null"}, expected ${row.likely}`);
            }

            const missingFlags = (row.flags ?? []).filter((flag) => !result.flags.includes(flag));
            if (missingFlags.length > 0) {
                problems.push(`missing flags ${missingFlags.join(",")} (has ${result.flags.join(",")})`);
            }

            if (problems.length === 0) {
                agreed++;
                continue;
            }

            const line = `[${row.source}] ${row.title} :: expected ${row.expected}; ${problems.join("; ")}`;
            mismatches.push(line);
            if (isTargetError(row.expected, result.class)) {
                targetErrors.push(line);
            }
        }

        const accuracy = agreed / corpus.length;
        const table = [...confusion.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, count]) => `  ${key}: ${count}`)
            .join("\n");
        console.log(
            `ps5 corpus: ${agreed}/${corpus.length} agree (${(accuracy * 100).toFixed(1)}%), target errors ${targetErrors.length}\n${table}`
        );
        if (mismatches.length > 0) {
            console.log(`mismatches:\n  ${mismatches.join("\n  ")}`);
        }

        expect(corpus.length).toBe(CORPUS_ROWS);
        expect(targetErrors).toEqual([]);
        expect(mismatches).toEqual([]);
    });

    it("quotes only text that exists in the listing", () => {
        for (const row of corpus) {
            const result = classify(ps5Profile, inputOf(row));
            const attributes = row.attributes ?? {};
            const sources: Record<string, string> = {
                title: row.title,
                description: row.description ?? "",
                // The ladder reads the attribute values sorted by key and joined, so a quote may span two of them.
                attributes: Object.keys(attributes)
                    .sort()
                    .map((key) => attributes[key])
                    .filter((value) => value.length > 0)
                    .join(" | "),
            };

            for (const evidence of result.evidence) {
                if (evidence.field === "price") {
                    continue;
                }

                expect(evidence.quote.length).toBeGreaterThan(0);
                expect({ field: evidence.field, quoted: sources[evidence.field].includes(evidence.quote) }).toEqual({
                    field: evidence.field,
                    quoted: true,
                });
            }
        }
    });

    it("explain gives the same answer as classify", () => {
        for (const row of corpus.slice(0, 60)) {
            expect(explainClassification(ps5Profile, inputOf(row)).classification).toEqual(
                classify(ps5Profile, inputOf(row))
            );
        }
    });
});

describe("ps5 profile rules", () => {
    it("pins the ladder fingerprint to the version: a rule change needs a version bump", () => {
        expect({ version: ps5Profile.version, fingerprint: ladderFingerprint(ps5Profile) }).toEqual(PINNED);
    });

    it("a price band edit moves the fingerprint, so it needs a version bump too", () => {
        const moved = { ...ps5Profile, bands: { ...ps5Profile.bands, ps5_pro: { minCzk: 1, maxCzk: 2 } } };

        expect(ladderFingerprint(moved)).not.toBe(ladderFingerprint(ps5Profile));
    });

    it("folds console spellings and quotes the original text", () => {
        expect(fold("Play Station 5 PRO", ps5Profile.fold)).toBe("ps5 pro");
        expect(fold("Predám PS-5 slim", ps5Profile.fold)).toBe("prodam ps5 slim");
        const folded = foldWithMap("Sony PlayStation 5 Pro", ps5Profile.fold);
        const start = folded.text.indexOf("ps5 pro");
        expect(quoteSpan(folded, { start, end: start + "ps5 pro".length })).toBe("PlayStation 5 Pro");
    });

    it("keeps the input hash stable for the same folded text and moves it when the text changes", () => {
        const base: ClassifierInput = {
            title: "PS5 Pro",
            description: null,
            descriptionComplete: false,
            attributes: {},
            price: { kind: "exact", czk: 30000 },
        };
        const same = classify(ps5Profile, { ...base, title: "ps5 pro" }).inputHash;
        expect(classify(ps5Profile, base).inputHash).toBe(same);
        expect(classify(ps5Profile, { ...base, title: "PS5 Pro 2TB" }).inputHash).not.toBe(same);
    });

    it("moves the input hash when an incomplete description changes and keeps attribute fields apart", () => {
        const base = textInput({ title: "PS5", description: "verze slim", descriptionComplete: false });
        const slim = classify(ps5Profile, base);
        const pro = classify(ps5Profile, { ...base, description: "Prodám PS5 Pro" });
        expect([slim.class, pro.class]).toEqual(["ps5_slim", "ps5_pro"]);
        expect(pro.inputHash).not.toBe(slim.inputHash);
        expect(classify(ps5Profile, { ...base, description: "VERZE  Slim" }).inputHash).toBe(slim.inputHash);
        expect(classify(ps5Profile, { ...base, descriptionComplete: true }).inputHash).not.toBe(slim.inputHash);

        const joined = classify(ps5Profile, { ...base, attributes: { a: "x\nb=y" } }).inputHash;
        const apart = classify(ps5Profile, { ...base, attributes: { a: "x", b: "y" } }).inputHash;
        expect(joined).not.toBe(apart);
    });

    it("counts a decimal number as one word of the negation window", () => {
        const classOf = (description: string) => classify(ps5Profile, textInput({ title: "PS5", description })).class;
        expect(classOf("Není ani 1.5 PS5 Pro.")).toBe("ps5_unknown");
        expect(classOf("Není ani 2,5 PS5 Pro.")).toBe("ps5_unknown");
    });

    it("reads only a whole CFI model number", () => {
        const classOf = (title: string) => classify(ps5Profile, textInput({ title })).class;
        expect(classOf("PS5 CFI-7016")).toBe("ps5_pro");
        expect(classOf("PS5 CFI-1216A")).toBe("ps5_original");
        // A model code with a letter suffix keeps a title without "ps5" out of not_a_console.
        expect(classOf("Sony CFI-1216A")).toBe("ps5_original");
        expect(classOf("Sony CFI-70123")).toBe("not_a_console");
        expect(classOf("PS5 CFI-70123")).not.toBe("ps5_pro");
        expect(classOf("PS5 CFI-20160")).not.toBe("ps5_slim");
    });

    it("classifies a long number before a non-console title in linear time", () => {
        const started = performance.now();
        classify(ps5Profile, textInput({ title: `abc ${"1".repeat(60)} ps5 x` }));
        expect(performance.now() - started).toBeLessThan(1000);
    });

    it("names the rule that gave the tier its confidence", () => {
        const profile = {
            ...ps5Profile,
            tiers: [
                {
                    id: "name",
                    fields: ["title"],
                    effect: "decide",
                    rules: [
                        { id: "weak", pattern: /\bps5\b/, means: "ps5_pro", confidence: 0.7, negatable: false },
                        { id: "strong", pattern: /\bpro\b/, means: "ps5_pro", confidence: 0.95, negatable: false },
                    ],
                },
            ],
        } satisfies ProductProfile<Ps5Class>;
        const result = explainClassification(profile, textInput({ title: "PS5 Pro" }));
        expect([result.classification.confidence, result.classification.ruleId]).toEqual([0.95, "strong"]);
        expect(result.rows.filter((row) => row.outcome === "decided").map((row) => row.rule)).toEqual(["strong"]);
    });

    it("reads attributes in a likely tier", () => {
        const profile = {
            ...ps5Profile,
            tiers: [
                {
                    id: "storage",
                    fields: ["attributes"],
                    effect: "likely",
                    rules: [
                        {
                            id: "storage.2tb",
                            pattern: /\b2 ?tb\b/,
                            means: "ps5_pro",
                            confidence: 0.4,
                            negatable: false,
                        },
                    ],
                },
            ],
        } satisfies ProductProfile<Ps5Class>;
        const result = classify(profile, { ...textInput({ title: "PS5" }), attributes: { capacity: "2 TB" } });
        expect([result.class, result.likely]).toEqual(["ps5_unknown", "ps5_pro"]);
    });

    it("ends a negation at the end of its sentence", () => {
        const classOf = (description: string) => classify(ps5Profile, textInput({ title: "PS5", description })).class;
        expect(classOf("Bez krabice. Prodám PS5 Pro.")).toBe("ps5_pro");
        expect(classOf("Není to PS5 Pro.")).toBe("ps5_unknown");
    });

    it("skips only the Pro mention the seller upgraded to", () => {
        const classOf = (description: string) => classify(ps5Profile, textInput({ title: "PS5", description })).class;
        expect(classOf("Prodám PS5 Pro. Přešel jsem na PS5 Pro loni.")).toBe("ps5_pro");
        expect(classOf("Prodám PS5, přešel jsem na PS5 Pro.")).toBe("ps5_unknown");
    });

    it("reads only the SKU map's own keys", () => {
        const classOf = (sku: string) =>
            classify(ps5Profile, { ...textInput({ title: "PS5" }), attributes: { sku } }).class;
        expect(classOf("constructor")).toBe("ps5_unknown");
        expect(classOf("sonps5pro")).toBe("ps5_pro");
    });

    it("quotes the original text after an emoji, also when a fold rule writes one", () => {
        const folded = foldWithMap("🎮 PlayStation 5 PRO", ps5Profile.fold);
        const start = folded.text.indexOf("ps5 pro");
        expect(quoteSpan(folded, { start, end: start + "ps5 pro".length })).toBe("PlayStation 5 PRO");

        const replaced = foldWithMap("x PS5", [{ pattern: /x/g, replace: "🎮" }]);
        const at = replaced.text.indexOf("ps5");
        expect(quoteSpan(replaced, { start: at, end: at + "ps5".length })).toBe("PS5");
    });

    it("reads a console bundle as the console, and an accessory for a Pro as an accessory", () => {
        const classOf = (title: string) => classify(ps5Profile, textInput({ title })).class;
        expect(classOf("2 ovladače + konzole PS5 Pro")).toBe("ps5_pro");
        expect(classOf("Ovladač pro PS5 Pro")).toBe("accessory_or_game");
        expect(classOf("Ovladač pro konzoli PS5 Pro")).toBe("accessory_or_game");
    });

    it("does not flag a drive the title says is missing", () => {
        const flagsOf = (title: string) => classify(ps5Profile, textInput({ title })).flags;
        expect(flagsOf("PS5 Pro bez optické mechaniky")).not.toContain("disc");
        expect(flagsOf("PS5 Pro bez optické mechaniky")).not.toContain("drive_added");
        expect(flagsOf("PS5 Pro bez diskové mechaniky")).not.toContain("disc");
        expect(flagsOf("PS5 Pro s mechanikou")).toEqual(expect.arrayContaining(["disc", "drive_added"]));
    });
});
