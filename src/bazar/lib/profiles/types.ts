import type { Price } from "@app/bazar/lib/types";

export type EvidenceField = "title" | "description" | "attributes" | "price";

/**
 * One spelling rewrite applied while folding. `replace` knows only `$&` and `$1` to `$9` (no named groups), and a
 * zero-width match is skipped, so a lookaround alone inserts nothing.
 */
export interface FoldRule {
    pattern: RegExp;
    replace: string;
}

export interface LadderRule<C extends string> {
    id: string;
    pattern: RegExp;
    /** The rule does not fire when this matches the same field. */
    unless?: RegExp;
    means: C;
    confidence: number;
    /** A description hit is ignored when a negation word stands within three words before it. */
    negatable: boolean;
}

export interface LadderTier<C extends string> {
    id: string;
    fields: readonly ("title" | "description" | "attributes")[];
    /** decide: the first hit sets the class. likely: a hit only fills Classification.likely (weak evidence). */
    effect: "decide" | "likely";
    rules: readonly LadderRule<C>[];
}

export interface FlagRule {
    id: string;
    pattern: RegExp;
    fields: readonly ("title" | "description" | "attributes")[];
}

export interface PriceBand {
    minCzk: number;
    maxCzk: number;
}

export interface ProductProfile<C extends string> {
    readonly id: string;
    /** Bump on every rule change. A test hashes fold, tiers and flags and fails when the hash moves without a bump. */
    readonly version: number;
    readonly classes: readonly C[];
    /** What the brief and the notification rules care about by default. */
    readonly targets: readonly C[];
    readonly unknownClass: C;
    readonly fold: readonly FoldRule[];
    readonly tiers: readonly LadderTier<C>[];
    readonly flags: readonly FlagRule[];
    /** Shop SKU or MPN to class: "SONPS5PRO" to "ps5_pro". */
    readonly skuMap: Readonly<Record<string, C>>;
    readonly bands: Readonly<Partial<Record<C, PriceBand>>>;
}

export interface Evidence<C extends string> {
    tier: string;
    rule: string;
    field: EvidenceField;
    /** Text that exists in the listing, as written (not folded). */
    quote: string;
    means: C | null;
}

export interface Classification<C extends string> {
    class: C;
    /** For an unknown class: the variant that weak evidence (storage, price band) points to. Never sets the class. */
    likely: C | null;
    /** 0..1 */
    confidence: number;
    ruleId: string;
    evidence: Evidence<C>[];
    flags: string[];
    ladderVersion: number;
    inputHash: string;
}

export interface ClassifierInput {
    title: string;
    description: string | null;
    descriptionComplete: boolean;
    attributes: Record<string, string>;
    price: Price;
}
