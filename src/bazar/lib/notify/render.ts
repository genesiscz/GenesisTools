import { DEPOSIT_PRICE_FLAG, type NotifyCandidate, type PlannedNotification } from "@app/bazar/lib/notify/plan";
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

/** The listed price, marked when the listing says the amount is only a reservation deposit. */
function priceText(c: NotifyCandidate, price: Price | null): string {
    const text = formatPrice(price);
    return c.flags.includes(DEPOSIT_PRICE_FLAG) ? `${text} (deposit, not the full price)` : text;
}

/** English, channel-agnostic text. "Far below market" names price_far_below_band: bait, a deposit or a broken unit. */
export function renderNotification(item: PlannedNotification): RenderedNotification {
    const c = item.candidate;
    const parts: string[] = [c.title];

    if (c.kind === "price_changed") {
        parts.push(`${priceText(c, c.oldPrice)} -> ${priceText(c, c.price)}`);
    } else {
        parts.push(priceText(c, c.price));
    }

    if (c.locality) {
        parts.push(c.locality);
    }

    if (c.flags.includes("price_far_below_band")) {
        parts.push("far below market: check before paying anything");
    }

    return { title: headline(c), message: parts.join(" · ") };
}

/** One line per listing with its title and link, so each match can be told apart and opened. */
export function renderDigest(items: readonly PlannedNotification[]): RenderedNotification {
    const lines = items.slice(0, 8).map((item) => {
        const c = item.candidate;
        const what = `${classLabel(c.class)} ${c.kind.replace(/_/g, " ")}`;
        return `${what}: ${c.title} · ${priceText(c, c.price)} (${c.sourceLabel}) ${c.url}`;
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
