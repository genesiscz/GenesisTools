import type { AutomaticPolishInput } from "../../polish/automatic";
import { buildAutomaticPolished } from "../../polish/automatic";
import type { MeetingContextResult } from "../context/observations";
import { diarizers } from "../diarization/registry";
import { embedVoiceWindows } from "../embedding/encode";
import type { AttributionMode } from "../evidence/attribution";
import type { IdentityMatcher } from "../identity/matching";
import { matchers } from "../identity/registry";
import type { LearningSupport } from "../learning/profile-view";
import { samplers } from "../sampling/registry";
import { clocks } from "../signal/clock";
import { defineMeetingPart } from "./defineMeetingPart";

type Identity = { kind: "label"; policy: AttributionMode } | { kind: "comparison"; matcher: IdentityMatcher };
type Publication = { build(input: AutomaticPolishInput): ReturnType<typeof buildAutomaticPolished> };
type Terms = { select(context: MeetingContextResult): MeetingContextResult["terms"] };
type OperationName =
    | "clock"
    | "channel"
    | "speech"
    | "diarize"
    | "sample"
    | "embed"
    | "identity"
    | "observe"
    | "assign"
    | "terms"
    | "review"
    | "learn"
    | "publish";

function defineMeetingParts<
    const T extends Record<OperationName, { ids: readonly string[]; create: (id: never) => unknown }>,
>(parts: T) {
    return Object.freeze(parts);
}

// The two acoustic operations own one backend. Never instantiate it twice or count it as two votes.
export const meetingParts = defineMeetingParts({
    clock: clocks,
    channel: defineMeetingPart<{ requiresVerifiedInput: boolean }>()({
        recorded: () => ({ requiresVerifiedInput: false }),
        verified: () => ({ requiresVerifiedInput: true }),
    }),
    speech: diarizers,
    diarize: diarizers,
    sample: samplers,
    embed: defineMeetingPart<typeof embedVoiceWindows>()({ current: () => embedVoiceWindows }),
    identity: defineMeetingPart<Identity>()({
        legacy: () => ({ kind: "label", policy: "legacy" }),
        guarded: () => ({ kind: "label", policy: "guarded" }),
        independent: () => ({ kind: "comparison", matcher: matchers.create("independent") }),
        "group-supported": () => ({ kind: "comparison", matcher: matchers.create("group-supported") }),
    }),
    observe: defineMeetingPart<{ screen: boolean }>()({
        "metadata-only": () => ({ screen: false }),
        "stored-ocr": () => ({ screen: true }),
    }),
    assign: defineMeetingPart<AttributionMode>()({ legacy: () => "legacy", guarded: () => "guarded" }),
    terms: defineMeetingPart<Terms>()({
        legacy: () => ({ select: () => [] }),
        contextual: () => ({ select: (context) => context.terms }),
    }),
    review: defineMeetingPart<{ material: boolean }>()({
        ordinary: () => ({ material: false }),
        consequential: () => ({ material: true }),
    }),
    learn: defineMeetingPart<LearningSupport["policy"]>()({
        current: () => "current",
        "meeting-only": () => "meeting-only",
        verified: () => "verified",
    }),
    publish: defineMeetingPart<Publication>()({
        authored: () => ({
            build() {
                throw new Error("An authored document requires the manual polish command");
            },
        }),
        extract: () => ({ build: buildAutomaticPolished }),
    }),
});
