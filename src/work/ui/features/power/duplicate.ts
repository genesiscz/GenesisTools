/**
 * "Duplicate", "New follow-up" and "New recheck" (M1-13): one batch makes the copy, its children when asked, and the
 * reference back to the source. A copy keeps the type, severity, tags, owner, dates, text, acceptance and the spotted
 * fields; a child copy keeps the fields the outline carries (title, type, severity, tags, owner, dates, estimate).
 */
import type { DuplicateMode } from "./open";
import { type BatchCall, defined } from "./replies";

export interface DuplicateSource {
    id: string;
    title: string;
    type: string;
    severity?: string;
    tags: readonly string[];
    for?: string;
    body?: string;
    acceptance?: string;
    fields: {
        where?: string;
        why?: string;
        userSees?: string;
        cost?: string;
        measured?: string;
        production?: boolean;
        start?: string;
        due?: string;
        estimate?: number;
    };
}

/** A descendant as the outline gives it; depth 1 is a direct child of the source. */
export interface DuplicateChild {
    depth: number;
    title: string;
    type: string;
    severity?: string;
    tags: readonly string[];
    for?: string;
    start?: string;
    due?: string;
    estimate?: number;
}

export const DUPLICATE_LINK: Record<Exclude<DuplicateMode, "duplicate">, "follow-up-of" | "recheck-of"> = {
    "follow-up": "follow-up-of",
    recheck: "recheck-of",
};

/** The title the dialog starts with. */
export function duplicateTitle(mode: DuplicateMode, title: string): string {
    const plain = title.replace(/^(Copy of|Follow-up:|Recheck:)\s+/i, "");
    return mode === "duplicate"
        ? `Copy of ${plain}`
        : mode === "follow-up"
          ? `Follow-up: ${plain}`
          : `Recheck: ${plain}`;
}

export interface DuplicatePlan {
    mode: DuplicateMode;
    title: string;
    type: string;
    /** The parent of the source: the copy lands beside it. */
    parent?: string;
    /** Copy the text and the acceptance (always on for a duplicate). */
    copyText: boolean;
    /** The descendants to copy too (a duplicate only), in outline order. */
    children: readonly DuplicateChild[];
}

export function duplicateCalls(source: DuplicateSource, plan: DuplicatePlan): BatchCall[] {
    const copy = plan.mode === "duplicate";
    const text = copy || plan.copyText;
    const first: BatchCall = {
        method: "add",
        params: defined({
            title: plan.title.trim(),
            type: plan.type,
            parent: plan.parent,
            severity: source.severity,
            tags: source.tags.length > 0 ? [...source.tags] : undefined,
            for: source.for,
            body: text ? source.body : undefined,
            acceptance: text ? source.acceptance : undefined,
            ...(copy
                ? {
                      where: source.fields.where,
                      why: source.fields.why,
                      userSees: source.fields.userSees,
                      cost: source.fields.cost,
                      measured: source.fields.measured,
                      production: source.fields.production,
                      start: source.fields.start,
                      due: source.fields.due,
                      estimate: source.fields.estimate,
                  }
                : {}),
        }),
    };

    if (plan.mode !== "duplicate") {
        return [first, { method: "link", params: { ref: "$1", kind: DUPLICATE_LINK[plan.mode], to: source.id } }];
    }

    // The call number of the newest copy at each depth; depth 0 is the copy of the source.
    const callAt = [1];
    const children = plan.children.map((child, index): BatchCall => {
        callAt[child.depth] = index + 2;
        callAt.length = child.depth + 1;
        return {
            method: "add",
            params: defined({
                title: child.title,
                type: child.type,
                parent: `$${callAt[child.depth - 1] ?? 1}`,
                severity: child.severity,
                tags: child.tags.length > 0 ? [...child.tags] : undefined,
                for: child.for,
                start: child.start,
                due: child.due,
                estimate: child.estimate,
            }),
        };
    });

    return [first, ...children];
}
