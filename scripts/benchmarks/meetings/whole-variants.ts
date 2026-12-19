import { basename } from "node:path";
import { type ModeName, modes, substitute } from "../../../src/meetings/lib/engine/modes";
import type { BindingChange } from "../../../src/meetings/lib/engine/modes/catalog";

// Closed, one-factor trials. Neither the source manifest nor an RPC request can supply a factory.
const trials = new Map<string, BindingChange>([
    ["clean-interior", { operation: "sample", adapter: "clean-interior" }],
    ["whole-line", { operation: "sample", adapter: "whole-line" }],
    ["bounded-window", { operation: "sample", adapter: "bounded-window" }],
    ["no-screen", { operation: "observe", adapter: "metadata-only" }],
    ["no-label-hints", { operation: "review", adapter: "focused" }],
    ["all-ranked", { operation: "review", adapter: "consequential" }],
    ["tagged-inputs", { operation: "channel", adapter: "measured" }],
    ["declared-inputs", { operation: "assign", adapter: "declared" }],
    ["recurring-activity", { operation: "assign", adapter: "recurring" }],
    ["current-activity", { operation: "assign", adapter: "corroborated" }],
    ["guarded-assignment", { operation: "assign", adapter: "guarded" }],
]);

export function trialMode({
    scratch,
    mode,
    variant,
    captured,
}: {
    scratch: string;
    mode: ModeName;
    variant?: string;
    captured: boolean;
}) {
    if (variant === undefined) {
        return;
    }
    const change = trials.get(variant);
    if (
        !change ||
        mode !== "automatic" ||
        !captured ||
        !scratch.startsWith("/private/") ||
        !basename(scratch).startsWith("meeting-replay-")
    ) {
        throw new Error("A registered comparison needs a captured recording in an isolated automatic replay");
    }
    return substitute(modes.automatic, change);
}
