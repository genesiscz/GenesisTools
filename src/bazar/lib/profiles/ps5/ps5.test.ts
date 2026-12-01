import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, explainClassification, ladderFingerprint } from "@app/bazar/lib/profiles/engine";
import { PS5_CLASSES, type Ps5Class, ps5Profile } from "@app/bazar/lib/profiles/ps5/profile";
import { fold, foldWithMap, quoteSpan } from "@app/bazar/lib/profiles/text";
import type { ClassifierInput } from "@app/bazar/lib/profiles/types";
import type { Price } from "@app/bazar/lib/types";
import { SafeJSON } from "@genesiscz/utils/json";

/** Bump together with ps5Profile.version whenever fold, tiers or flags change. */
const PINNED = { version: 5, fingerprint: "15928992edf732727bf9ecaa896f91a238d31db4c7e22983c0c895233a498a2f" };

interface CorpusRow {
    source: string;
    title: string;
    price: Price;
    expected: Ps5Class;
    likely?: Ps5Class;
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

    if (value.likely !== undefined && !isPs5Class(value.likely)) {
        throw new Error(`corpus line ${line} has an unknown likely class`);
    }

    return {
        source: value.source,
        title: value.title,
        price: value.price,
        expected: value.expected,
        likely: value.likely,
        flags: Array.isArray(value.flags) ? value.flags.filter((flag) => typeof flag === "string") : undefined,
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

function isTargetError(expected: Ps5Class, actual: Ps5Class): boolean {
    if (actual === "ps5_pro") {
        return expected !== "ps5_pro";
    }

    return expected === "ps5_pro" && actual !== "ps5_unknown";
}

describe("ps5 profile corpus", () => {
    const corpus = loadCorpus();

    it("labels every real title with zero target-class errors and above 95% agreement", () => {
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

        expect(targetErrors).toEqual([]);
        expect(accuracy).toBeGreaterThan(0.95);
    });

    it("quotes only text that exists in the listing", () => {
        for (const row of corpus) {
            const result = classify(ps5Profile, inputOf(row));
            const sources = [row.title, row.description ?? "", ...Object.values(row.attributes ?? {})];

            for (const evidence of result.evidence) {
                if (evidence.field === "price") {
                    continue;
                }

                expect(sources.some((source) => source.includes(evidence.quote))).toBe(true);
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
});
