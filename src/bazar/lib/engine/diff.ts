import {
    contentHash,
    type ObservedColumns,
    observedColumns,
    rowAvailability,
    rowPrice,
    splitContentHash,
} from "@app/bazar/lib/store/listings";
import type { ListingRow } from "@app/bazar/lib/store/schema";
import type { Availability, EventKind, RawListing } from "@app/bazar/lib/types";

export interface EventDraft {
    kind: EventKind;
    old?: unknown;
    new?: unknown;
}

const STOCKED: readonly Availability[] = ["in_stock", "preorder"];

/** listed/reserved move a bazaar ad; in_stock/preorder/out_of_stock move a shop SKU. unknown never moves anything. */
function availabilityEvent(prev: Availability, next: Availability): EventDraft | null {
    if (next === "unknown" || prev === next) {
        return null;
    }

    if (prev === "listed" && next === "reserved") {
        return { kind: "reserved", old: prev, new: next };
    }

    if (prev === "reserved" && next === "listed") {
        return { kind: "unreserved", old: prev, new: next };
    }

    if (prev === "out_of_stock" && STOCKED.includes(next)) {
        return { kind: "restocked", old: prev, new: next };
    }

    if (STOCKED.includes(prev) && next === "out_of_stock") {
        return { kind: "sold_out", old: prev, new: next };
    }

    return null;
}

/**
 * The stored columns after an observation: unknown availability keeps the previous value, and neither a snippet nor
 * an empty description replaces a complete description (a detail answer without the field is not a cleared text).
 * The content hash is computed from the merged text.
 */
export function mergeObserved(prev: ListingRow, next: RawListing): ObservedColumns {
    const columns = observedColumns(next);

    if (next.availability === "unknown") {
        columns.availability = prev.availability;
    }

    if ((!next.descriptionComplete || !next.description?.trim()) && prev.description_complete === 1) {
        columns.description = prev.description;
        columns.description_complete = 1;
    }

    if (next.seller.key === null && prev.seller_key !== null) {
        columns.seller_key = prev.seller_key;
    }

    columns.content_hash = contentHash({
        title: columns.title,
        description: columns.description,
        descriptionComplete: columns.description_complete === 1,
    });
    return columns;
}

/**
 * Pure. What changed between the stored row and a new observation. Price: exact to exact only. Edited: the folded
 * title moved, or a complete description moved against a complete one. Bumped: bumpedAt moved. postedAt and topped
 * are never a change.
 */
export function diffListing(prev: ListingRow, next: RawListing): EventDraft[] {
    const drafts: EventDraft[] = [];
    const oldPrice = rowPrice(prev);

    if (oldPrice.kind === "exact" && next.price.kind === "exact" && oldPrice.czk !== next.price.czk) {
        drafts.push({ kind: "price_changed", old: oldPrice, new: next.price });
    }

    const availability = availabilityEvent(rowAvailability(prev), next.availability);

    if (availability) {
        drafts.push(availability);
    }

    const before = splitContentHash(prev.content_hash);
    const after = splitContentHash(mergeObserved(prev, next).content_hash);
    const descriptionMoved =
        before.description !== "" && after.description !== "" && before.description !== after.description;

    if (before.title !== after.title || descriptionMoved) {
        drafts.push({ kind: "edited", old: { title: prev.title }, new: { title: next.title } });
    }

    if (next.bumpedAt !== null && prev.bumped_at !== null && next.bumpedAt !== prev.bumped_at) {
        drafts.push({ kind: "bumped", old: prev.bumped_at, new: next.bumpedAt });
    }

    return drafts;
}
