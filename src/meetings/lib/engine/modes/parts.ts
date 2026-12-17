import { publications } from "../authoring/Publication";
import { readers } from "../context/registry";
import { termSelectors } from "../context/TermSelection";
import { diarizers } from "../diarization/registry";
import { encodings } from "../embedding/WindowEncoding";
import { assignments } from "../evidence/registry";
import { identities } from "../identity/registry";
import { libraries } from "../learning/registry";
import { reviewPolicies } from "../review/registry";
import { samplers } from "../sampling/registry";
import { channels } from "../signal/ChannelEvidence";
import { clocks } from "../signal/clock";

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
    channel: channels,
    speech: diarizers,
    diarize: diarizers,
    sample: samplers,
    embed: encodings,
    identity: identities,
    observe: readers,
    assign: assignments,
    terms: termSelectors,
    review: reviewPolicies,
    learn: libraries,
    publish: publications,
});
