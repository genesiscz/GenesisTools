import { nameKey } from "@genesiscz/utils/meetings/people";
import { type LineSpan, type SpeakerFacts, speakersFor } from "../../speaker-eligibility";
import type { VoiceTurn } from "../sampling/VoiceSampler";
import { type PhysicalSpan, validPhysicalSpan } from "../signal/VerifiedPcm";

/** One provisional observation of the input, without creating an occupied seat for any named person. */
export function provisionalOccupancy({
    line,
    before,
    after,
    observation,
}: {
    line: LineSpan;
    before: SpeakerFacts;
    after: SpeakerFacts;
    observation?: { readonly span: PhysicalSpan; readonly turns: readonly VoiceTurn[] };
}) {
    const first = speakersFor(line, before);
    const final = speakersFor(line, after);
    const stable =
        first.channel.strong &&
        final.channel.strong &&
        first.channel.side === final.channel.side &&
        Number.isFinite(line.fromSec) &&
        line.fromSec >= 0 &&
        line.fromSec < line.toSec &&
        Number.isFinite(line.toSec);
    const present = new Set(final.choices.map(nameKey));
    const groups =
        observation &&
        [
            ...new Set(
                observation.turns.flatMap((turn) =>
                    validPhysicalSpan(observation.span) &&
                    validPhysicalSpan(turn) &&
                    turn.fromSample < observation.span.toSample &&
                    observation.span.fromSample < turn.toSample
                        ? [turn.group]
                        : []
                )
            ),
        ].sort();
    return {
        line: { ...line },
        groups,
        before: first,
        after: final,
        side: stable ? first.channel.side : ("unknown" as const),
        eligible: stable ? first.choices.filter((person) => present.has(nameKey(person))) : [],
    };
}
