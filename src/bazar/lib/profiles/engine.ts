import { createHash } from "node:crypto";
import { type FoldedText, foldWithMap, quoteSpan } from "@app/bazar/lib/profiles/text";
import type {
    Classification,
    ClassifierInput,
    Evidence,
    LadderRule,
    LadderTier,
    PriceBand,
    ProductProfile,
} from "@app/bazar/lib/profiles/types";
import { SafeJSON } from "@genesiscz/utils/json";

type TextField = "title" | "description" | "attributes";

/** A description hit is ignored when one of these words stands within three words before it. */
export const NEGATION_WORDS: readonly string[] = ["ne", "neni", "bez", "misto"];
const NEGATION_WINDOW = 3;
/** Description evidence never claims more than this. */
const DESCRIPTION_CONFIDENCE_CAP = 0.8;
/** Below this the title answer is weak, and the description is read. */
const TITLE_CONFIDENCE_FLOOR = 0.6;
const MULTI_VARIANT_CONFIDENCE = 0.5;
const SKU_CONFIDENCE = 0.99;
const SKU_ATTRIBUTE_KEYS: readonly string[] = ["sku", "mpn"];

export type ExplainOutcome =
    | "decided"
    | "agreed"
    | "disagreed"
    | "overruled"
    | "not_needed"
    | "likely"
    | "likely_ignored"
    | "blocked_by_unless"
    | "negated";

/** One rule that matched, and what the ladder did with it. */
export interface ExplainRow<C extends string> {
    tier: string;
    effect: "decide" | "likely";
    rule: string;
    field: TextField;
    means: C;
    quote: string;
    outcome: ExplainOutcome;
    reason: string;
}

export interface ClassificationExplain<C extends string> {
    classification: Classification<C>;
    folded: { title: string; description: string | null };
    rows: ExplainRow<C>[];
}

interface Hit<C extends string> {
    tier: string;
    effect: "decide" | "likely";
    rule: string;
    field: TextField;
    means: C;
    confidence: number;
    quote: string;
}

interface TierAnswer<C extends string> {
    tier: string;
    class: C;
    confidence: number;
    ruleId: string;
    hits: Hit<C>[];
    multiVariant: boolean;
}

type Texts = Partial<Record<TextField, FoldedText>>;

const compiled = new WeakMap<RegExp, RegExp>();

function scanner(pattern: RegExp): RegExp {
    const cached = compiled.get(pattern);
    if (cached) {
        return cached;
    }

    const flags = new Set(pattern.flags.split(""));
    flags.add("g");
    flags.add("d");
    const regex = new RegExp(pattern.source, [...flags].join(""));
    compiled.set(pattern, regex);
    return regex;
}

function tester(pattern: RegExp): RegExp {
    return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
}

function isWordChar(char: string): boolean {
    return /[a-z0-9]/.test(char);
}

/** A sentence or clause ends at index: ".", "!", "?" or ";" not followed by a letter or digit (so "1.5" is one word). */
function endsClause(text: string, index: number): boolean {
    return /[.!?;]/.test(text[index]) && !isWordChar(text[index + 1] ?? "");
}

/** A "." or "," between two digits joins a decimal number into one word ("1.5", "2,5"). */
function isDecimalSeparator(text: string, index: number): boolean {
    return /[.,]/.test(text[index]) && /\d/.test(text[index - 1] ?? "") && /\d/.test(text[index + 1] ?? "");
}

/** Reads back from the hit at most NEGATION_WINDOW words, and never past the end of the previous sentence. */
function isNegated(text: string, start: number): boolean {
    let index = start - 1;

    for (let words = 0; words < NEGATION_WINDOW; words++) {
        while (index >= 0 && !isWordChar(text[index])) {
            if (endsClause(text, index)) {
                return false;
            }

            index--;
        }

        if (index < 0) {
            return false;
        }

        const end = index + 1;
        while (index >= 0 && (isWordChar(text[index]) || isDecimalSeparator(text, index))) {
            index--;
        }

        if (NEGATION_WORDS.includes(text.slice(index + 1, end))) {
            return true;
        }
    }

    return false;
}

interface RuleMatch {
    quote: string;
    status: "hit" | "blocked_by_unless" | "negated";
}

function matchRule<C extends string>(rule: LadderRule<C>, field: TextField, folded: FoldedText): RuleMatch | null {
    const regex = scanner(rule.pattern);
    regex.lastIndex = 0;
    let negated: RuleMatch | null = null;

    for (let match = regex.exec(folded.text); match !== null; match = regex.exec(folded.text)) {
        if (match[0].length === 0) {
            regex.lastIndex++;
            continue;
        }

        const groupSpan = match.indices?.groups?.q;
        const [start, end] = groupSpan ?? [match.index, match.index + match[0].length];
        const quote = quoteSpan(folded, { start, end });

        if (rule.unless && tester(rule.unless).test(folded.text)) {
            return { quote, status: "blocked_by_unless" };
        }

        if (field === "description" && rule.negatable && isNegated(folded.text, match.index)) {
            negated ??= { quote, status: "negated" };
            continue;
        }

        return { quote, status: "hit" };
    }

    return negated;
}

interface TierScan<C extends string> {
    hits: Hit<C>[];
    rows: ExplainRow<C>[];
}

/** The class a SKU names: only the profile's own keys (upper case first), never an inherited Object member. */
function skuClass<C extends string>(skuMap: ProductProfile<C>["skuMap"], value: string): C | undefined {
    for (const key of [value.toUpperCase(), value]) {
        if (Object.hasOwn(skuMap, key)) {
            return skuMap[key];
        }
    }

    return undefined;
}

function skuHits<C extends string>(profile: ProductProfile<C>, tier: LadderTier<C>, input: ClassifierInput): Hit<C>[] {
    const hits: Hit<C>[] = [];

    for (const key of SKU_ATTRIBUTE_KEYS) {
        const value = input.attributes[key];
        if (!value) {
            continue;
        }

        const means = skuClass(profile.skuMap, value.trim());
        if (!means) {
            continue;
        }

        hits.push({
            tier: tier.id,
            effect: tier.effect,
            rule: `sku.${key}`,
            field: "attributes",
            means,
            confidence: SKU_CONFIDENCE,
            quote: value,
        });
    }

    return hits;
}

function scanTier<C extends string>({
    profile,
    tier,
    texts,
    fields,
    input,
    skuTierId,
}: {
    profile: ProductProfile<C>;
    tier: LadderTier<C>;
    texts: Texts;
    fields: readonly TextField[];
    input: ClassifierInput;
    skuTierId: string | null;
}): TierScan<C> {
    const hits: Hit<C>[] = [];
    const rows: ExplainRow<C>[] = [];
    const readable = tier.fields.filter((field) => fields.includes(field));

    if (tier.id === skuTierId && readable.includes("attributes")) {
        hits.push(...skuHits(profile, tier, input));
    }

    for (const rule of tier.rules) {
        for (const field of readable) {
            const folded = texts[field];
            if (!folded) {
                continue;
            }

            const match = matchRule(rule, field, folded);
            if (!match) {
                continue;
            }

            if (match.status !== "hit") {
                rows.push({
                    tier: tier.id,
                    effect: tier.effect,
                    rule: rule.id,
                    field,
                    means: rule.means,
                    quote: match.quote,
                    outcome: match.status,
                    reason:
                        match.status === "negated"
                            ? "a negation word stands within three words before it"
                            : "its unless pattern matched the same field",
                });
                continue;
            }

            const confidence =
                field === "description" ? Math.min(rule.confidence, DESCRIPTION_CONFIDENCE_CAP) : rule.confidence;
            hits.push({
                tier: tier.id,
                effect: tier.effect,
                rule: rule.id,
                field,
                means: rule.means,
                confidence,
                quote: match.quote,
            });
            break;
        }
    }

    return { hits, rows };
}

/** The hit that gives a tier its confidence: the most confident one, the first of equals. */
function strongestHit<C extends string>(hits: Hit<C>[]): Hit<C> {
    return hits.reduce((top, hit) => (hit.confidence > top.confidence ? hit : top), hits[0]);
}

function answerOf<C extends string>(profile: ProductProfile<C>, tier: string, hits: Hit<C>[]): TierAnswer<C> {
    const classes = [...new Set(hits.map((hit) => hit.means))];

    if (classes.length > 1) {
        return {
            tier,
            class: profile.unknownClass,
            confidence: MULTI_VARIANT_CONFIDENCE,
            ruleId: `${tier}.multi_variant`,
            hits,
            multiVariant: true,
        };
    }

    const best = strongestHit(hits);
    return { tier, class: classes[0], confidence: best.confidence, ruleId: best.rule, hits, multiVariant: false };
}

function hitRow<C extends string>(hit: Hit<C>, outcome: ExplainOutcome, reason: string): ExplainRow<C> {
    return {
        tier: hit.tier,
        effect: hit.effect,
        rule: hit.rule,
        field: hit.field,
        means: hit.means,
        quote: hit.quote,
        outcome,
        reason,
    };
}

interface DecidePass<C extends string> {
    answer: TierAnswer<C> | null;
    losers: Hit<C>[];
    rows: ExplainRow<C>[];
}

function decidePass<C extends string>({
    profile,
    texts,
    fields,
    input,
}: {
    profile: ProductProfile<C>;
    texts: Texts;
    fields: readonly TextField[];
    input: ClassifierInput;
}): DecidePass<C> {
    const skuTier = profile.tiers.find((tier) => tier.effect === "decide" && tier.fields.includes("attributes"));
    let answer: TierAnswer<C> | null = null;
    const losers: Hit<C>[] = [];
    const rows: ExplainRow<C>[] = [];

    for (const tier of profile.tiers) {
        if (tier.effect !== "decide") {
            continue;
        }

        const scan = scanTier({ profile, tier, texts, fields, input, skuTierId: skuTier?.id ?? null });
        rows.push(...scan.rows);

        if (scan.hits.length === 0) {
            continue;
        }

        if (!answer) {
            answer = answerOf(profile, tier.id, scan.hits);
            const decided = answer;
            const winner = decided.multiVariant ? null : strongestHit(scan.hits);
            for (const hit of scan.hits) {
                const outcome: ExplainOutcome = decided.multiVariant
                    ? "disagreed"
                    : hit === winner
                      ? "decided"
                      : "agreed";
                const reason = decided.multiVariant
                    ? "rules of the same tier name different classes, so the class is unknown (multi_variant)"
                    : `first deciding tier (${tier.id})`;
                rows.push(hitRow(hit, outcome, reason));
            }

            continue;
        }

        for (const hit of scan.hits) {
            const same = hit.means === answer.class;
            if (!same) {
                losers.push(hit);
            }

            rows.push(
                hitRow(
                    hit,
                    same ? "not_needed" : "overruled",
                    same
                        ? `agrees, but tier ${answer.tier} already decided`
                        : `higher tier ${answer.tier} decided ${answer.class}`
                )
            );
        }
    }

    return { answer, losers, rows };
}

function likelyPass<C extends string>({
    profile,
    texts,
    fields,
    input,
}: {
    profile: ProductProfile<C>;
    texts: Texts;
    fields: readonly TextField[];
    input: ClassifierInput;
}): { hits: Hit<C>[]; rows: ExplainRow<C>[] } {
    const hits: Hit<C>[] = [];
    const rows: ExplainRow<C>[] = [];

    for (const tier of profile.tiers) {
        if (tier.effect !== "likely") {
            continue;
        }

        const scan = scanTier({ profile, tier, texts, fields, input, skuTierId: null });
        rows.push(...scan.rows);
        hits.push(...scan.hits);
    }

    return { hits, rows };
}

function bandOf<C extends string>(profile: ProductProfile<C>, cls: C): PriceBand | undefined {
    return profile.bands[cls];
}

function inBand(band: PriceBand, czk: number): boolean {
    return czk >= band.minCzk && czk <= band.maxCzk;
}

function bandsContaining<C extends string>(profile: ProductProfile<C>, czk: number): C[] {
    return profile.classes.filter((cls) => {
        const band = bandOf(profile, cls);
        return band !== undefined && inBand(band, czk);
    });
}

function foldedAttributes(
    attributes: Record<string, string>,
    rules: ProductProfile<string>["fold"]
): FoldedText | undefined {
    const values = Object.keys(attributes)
        .sort()
        .map((key) => attributes[key])
        .filter((value) => value.length > 0);
    if (values.length === 0) {
        return undefined;
    }

    return foldWithMap(values.join(" | "), rules);
}

/**
 * sha256 of a JSON array: the folded title, the folded description with its completeness (a snippet can raise the
 * class too) and the sorted attribute pairs. JSON keeps every field apart, whatever characters a value holds.
 */
export function classifierInputHash<C extends string>(profile: ProductProfile<C>, input: ClassifierInput): string {
    const title = foldWithMap(input.title, profile.fold).text;
    const description = input.description ? foldWithMap(input.description, profile.fold).text : null;
    const descriptionComplete = description !== null && input.descriptionComplete;
    const attributes = Object.keys(input.attributes)
        .sort()
        .map((key) => [key, input.attributes[key]]);
    const encoded = SafeJSON.stringify([title, description, descriptionComplete, attributes], { strict: true });
    return createHash("sha256").update(encoded).digest("hex");
}

function serializeRegex(pattern: RegExp | undefined): string | null {
    return pattern ? `/${pattern.source}/${pattern.flags}` : null;
}

/**
 * The hash of everything that decides a class: fold rules, tiers, flags, the SKU map, the unknown and target classes,
 * and the engine's own settings (negation, confidence caps and floors). A test pins it together with profile.version,
 * so a rule or setting change without a version bump fails. A change to the engine's code is not hashed: bump the
 * version by hand when it can move a class.
 */
export function ladderFingerprint<C extends string>(profile: ProductProfile<C>): string {
    const shape = {
        unknownClass: profile.unknownClass,
        targets: profile.targets,
        classes: profile.classes,
        // The bands drive likely, the price flags and the console gate: a band edit changes stored classes too.
        bands: profile.classes.flatMap((cls) => {
            const band = bandOf(profile, cls);
            return band ? [[cls, band.minCzk, band.maxCzk]] : [];
        }),
        engine: {
            negationWords: NEGATION_WORDS,
            negationWindow: NEGATION_WINDOW,
            descriptionConfidenceCap: DESCRIPTION_CONFIDENCE_CAP,
            titleConfidenceFloor: TITLE_CONFIDENCE_FLOOR,
            multiVariantConfidence: MULTI_VARIANT_CONFIDENCE,
            skuConfidence: SKU_CONFIDENCE,
            skuAttributeKeys: SKU_ATTRIBUTE_KEYS,
        },
        fold: profile.fold.map((rule) => [serializeRegex(rule.pattern), rule.replace]),
        tiers: profile.tiers.map((tier) => ({
            id: tier.id,
            fields: tier.fields,
            effect: tier.effect,
            rules: tier.rules.map((rule) => [
                rule.id,
                serializeRegex(rule.pattern),
                serializeRegex(rule.unless),
                rule.means,
                rule.confidence,
                rule.negatable,
            ]),
        })),
        flags: profile.flags.map((flag) => [flag.id, serializeRegex(flag.pattern), flag.fields]),
        sku: Object.keys(profile.skuMap)
            .sort()
            .map((key) => [key, profile.skuMap[key]]),
    };
    return createHash("sha256")
        .update(SafeJSON.stringify(shape, { strict: true }))
        .digest("hex");
}

function evidenceOf<C extends string>(hit: Hit<C>): Evidence<C> {
    return { tier: hit.tier, rule: hit.rule, field: hit.field, quote: hit.quote, means: hit.means };
}

function pushFlag(flags: string[], flag: string): void {
    if (!flags.includes(flag)) {
        flags.push(flag);
    }
}

function patternFlags<C extends string>(
    profile: ProductProfile<C>,
    texts: Texts,
    descriptionComplete: boolean
): string[] {
    const flags: string[] = [];

    for (const rule of profile.flags) {
        for (const field of rule.fields) {
            if (field === "description" && !descriptionComplete) {
                continue;
            }

            const folded = texts[field];
            if (folded && tester(rule.pattern).test(folded.text)) {
                pushFlag(flags, rule.id);
                break;
            }
        }
    }

    return flags;
}

function evaluate<C extends string>(profile: ProductProfile<C>, input: ClassifierInput): ClassificationExplain<C> {
    const title = foldWithMap(input.title, profile.fold);
    const description = input.description ? foldWithMap(input.description, profile.fold) : undefined;
    const attributes = foldedAttributes(input.attributes, profile.fold);
    const titleTexts: Texts = { title, attributes };
    const rows: ExplainRow<C>[] = [];

    const titlePass = decidePass({ profile, texts: titleTexts, fields: ["title", "attributes"], input });
    rows.push(...titlePass.rows);
    let answer = titlePass.answer;
    let losers = titlePass.losers;
    let descriptionRead = false;

    const weak = !answer || answer.class === profile.unknownClass || answer.confidence < TITLE_CONFIDENCE_FLOOR;
    if (weak && description) {
        descriptionRead = true;
        const descPass = decidePass({ profile, texts: { description }, fields: ["description"], input });
        const candidate = descPass.answer;
        const titleConfidence = answer?.confidence ?? 0;
        const raises =
            candidate !== null &&
            candidate.class !== profile.unknownClass &&
            (answer === null || answer.class === profile.unknownClass || candidate.confidence > titleConfidence);
        const accepted = candidate !== null && (raises || input.descriptionComplete);

        for (const row of descPass.rows) {
            if (accepted || row.outcome === "negated" || row.outcome === "blocked_by_unless") {
                rows.push(row);
                continue;
            }

            rows.push({
                ...row,
                outcome: "overruled",
                reason: "a description snippet can raise a class but never lower it",
            });
        }

        if (accepted && candidate) {
            answer = candidate;
            losers = descPass.losers;
        }
    }

    const flags: string[] = [];
    const evidence: Evidence<C>[] = [];
    let cls = profile.unknownClass;
    let confidence = 0;
    let ruleId = "none";

    if (answer) {
        cls = answer.class;
        confidence = answer.confidence;
        ruleId = answer.ruleId;
        evidence.push(...answer.hits.map(evidenceOf));
        if (answer.multiVariant) {
            pushFlag(flags, "multi_variant");
        }
    }

    for (const loser of losers) {
        if (bandOf(profile, cls) && bandOf(profile, loser.means)) {
            pushFlag(flags, "variant_conflict");
            evidence.push(evidenceOf(loser));
        }
    }

    const likelyTexts: Texts =
        descriptionRead && description ? { title, description, attributes } : { title, attributes };
    const likelyFields: TextField[] = descriptionRead
        ? ["title", "attributes", "description"]
        : ["title", "attributes"];
    const likelyScan = likelyPass({ profile, texts: likelyTexts, fields: likelyFields, input });
    let likely: C | null = null;

    if (cls === profile.unknownClass) {
        const named = [...new Set(likelyScan.hits.map((hit) => hit.means))];
        if (named.length === 1) {
            likely = named[0];
            evidence.push(...likelyScan.hits.map(evidenceOf));
        }

        for (const hit of likelyScan.hits) {
            rows.push(
                hitRow(
                    hit,
                    named.length === 1 ? "likely" : "likely_ignored",
                    named.length === 1 ? "weak evidence fills likely, never the class" : "weak evidence disagrees"
                )
            );
        }
    } else {
        for (const hit of likelyScan.hits) {
            rows.push(hitRow(hit, "likely_ignored", `the class is already ${cls}`));
        }
    }

    const consoleLike = cls === profile.unknownClass || bandOf(profile, cls) !== undefined;
    if (consoleLike) {
        const flagTexts: Texts = { title, description, attributes };
        for (const flag of patternFlags(profile, flagTexts, input.descriptionComplete)) {
            pushFlag(flags, flag);
        }

        const price = input.price;
        if (price.kind === "exact") {
            const containing = bandsContaining(profile, price.czk);
            const compareTo = cls === profile.unknownClass ? likely : cls;
            const band = compareTo ? bandOf(profile, compareTo) : undefined;

            if (compareTo && band && price.czk < band.minCzk && profile.targets.includes(compareTo)) {
                pushFlag(flags, "price_far_below_band");
            }

            if (compareTo && band && !inBand(band, price.czk) && containing.length > 0) {
                pushFlag(flags, "price_like_other_class");
            }

            if (cls === profile.unknownClass && likely === null && containing.length === 1) {
                likely = containing[0];
                evidence.push({ tier: "price", rule: "band", field: "price", quote: String(price.czk), means: likely });
            }
        } else if (price.kind !== "free") {
            pushFlag(flags, "price_unknown");
        }
    }

    if (cls === profile.unknownClass) {
        pushFlag(flags, "needs_agent");
    }

    // Only the description named a target class: sellers mention other models there ("I already bought a PS5 Pro"),
    // so the agent confirms it.
    if (profile.targets.includes(cls) && answer?.hits.every((hit) => hit.field === "description")) {
        pushFlag(flags, "from_description");
    }

    const classification: Classification<C> = {
        class: cls,
        likely,
        confidence,
        ruleId,
        evidence,
        flags,
        ladderVersion: profile.version,
        inputHash: classifierInputHash(profile, input),
    };

    return { classification, folded: { title: title.text, description: description?.text ?? null }, rows };
}

/** Runs the ladder: the first deciding tier sets the class; likely tiers and the price band only fill likely. */
export function classify<C extends string>(profile: ProductProfile<C>, input: ClassifierInput): Classification<C> {
    return evaluate(profile, input).classification;
}

/** The same answer as classify, with every rule that matched and why it did or did not decide. */
export function explainClassification<C extends string>(
    profile: ProductProfile<C>,
    input: ClassifierInput
): ClassificationExplain<C> {
    return evaluate(profile, input);
}
