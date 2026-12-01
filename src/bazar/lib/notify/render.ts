import type { NotifyCandidate, PlannedNotification } from "@app/bazar/lib/notify/plan";
import type { Price } from "@app/bazar/lib/types";

export interface RenderedNotification {
    title: string;
    message: string;
}

export function formatPrice(price: Price | null): string {
    if (!price) {
        return "price unknown";
    }

    switch (price.kind) {
        case "exact":
            return `${price.czk.toLocaleString("cs-CZ")} Kč`;
        case "auction_bid":
            return `bid ${price.czk.toLocaleString("cs-CZ")} Kč`;
        case "agreement":
            return "price by agreement";
        case "in_text":
            return "price in the text";
        case "offer":
            return "make an offer";
        case "free":
            return "free";
        default:
            return "price unknown";
    }
}

export function classLabel(value: string | null): string {
    return value === null ? "unclassified" : value.replace(/_/g, " ").toUpperCase();
}

function headline(c: NotifyCandidate): string {
    const label = classLabel(c.class);

    switch (c.kind) {
        case "created":
            return `New ${label} on ${c.sourceLabel}`;
        case "relisted":
            return `${label} listed again on ${c.sourceLabel}`;
        case "price_changed":
            return `${label} price drop on ${c.sourceLabel}`;
        case "restocked":
            return `${label} back in stock at ${c.sourceLabel}`;
        default:
            return `${label}: ${c.kind.replace(/_/g, " ")} on ${c.sourceLabel}`;
    }
}

/** English, channel-agnostic text. "Far below market" names price_far_below_band: bait, a deposit or a broken unit. */
export function renderNotification(item: PlannedNotification): RenderedNotification {
    const c = item.candidate;
    const parts: string[] = [c.title];

    if (c.kind === "price_changed") {
        parts.push(`${formatPrice(c.oldPrice)} -> ${formatPrice(c.price)}`);
    } else {
        parts.push(formatPrice(c.price));
    }

    if (c.locality) {
        parts.push(c.locality);
    }

    if (c.flags.includes("price_far_below_band")) {
        parts.push("far below market: check before paying anything");
    }

    return { title: headline(c), message: parts.join(" · ") };
}

export function renderDigest(items: readonly PlannedNotification[]): RenderedNotification {
    const lines = items.slice(0, 8).map((item) => {
        const c = item.candidate;
        return `${classLabel(c.class)} ${c.kind.replace(/_/g, " ")}: ${formatPrice(c.price)} (${c.sourceLabel})`;
    });

    if (items.length > 8) {
        lines.push(`and ${items.length - 8} more`);
    }

    return { title: `${items.length} more bazar matches`, message: lines.join("\n") };
}

export function renderHealth(input: {
    sourceLabel: string;
    status: string;
    failedRuns: number;
    recovered: boolean;
}): RenderedNotification {
    if (input.recovered) {
        return {
            title: `${input.sourceLabel} reads work again`,
            message: `${input.sourceLabel} returned a good read.`,
        };
    }

    return {
        title: `${input.sourceLabel} reads are failing`,
        message: `${input.failedRuns} runs in a row ended ${input.status}. Removals on ${input.sourceLabel} are not known until it recovers.`,
    };
}
