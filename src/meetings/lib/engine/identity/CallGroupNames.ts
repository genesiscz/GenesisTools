import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { assessIndicator } from "../../speaker-indicator";
import type { VoiceGroups } from "../../voice-names";
import type { GroupName } from "./GroupNaming";

/**
 * On the owner's meetings the person shown on at least 5 lines of a call voice and on 70 % of its shown lines was the
 * known speaker of that voice in 8 of 8 voices; the one voice under 70 % was wrong (ADR 0088).
 */
const LEAST_LINES = 5;
const LEAST_SHARE = 0.7;
/** The display lags the speech and lights for noise, so it never says more than this. */
const MOST = 0.85;

/**
 * Names the call's voices by who the call showed speaking on their lines. A microphone voice gets nothing: the display
 * there shows the people at the other end.
 */
export function nameGroupsByCall(options: {
    groups: VoiceGroups;
    lines: readonly LineEvidence[];
    selfName?: string;
    /** The one name a person stands under in this meeting. */
    personName: (name: string) => string;
}): GroupName[] {
    const { groups, personName, selfName = "" } = options;
    const { ignored } = assessIndicator({ lines: [...options.lines], selfName });
    const shown = new Map<string, Map<string, number>>();
    for (const line of options.lines) {
        const group = groups.lines.get(line.index);
        if (
            group === undefined ||
            groups.voices.get(group)?.seat !== "call" ||
            line.speakingUnknown ||
            ignored.has(line.index)
        ) {
            continue;
        }

        const [first, second] = Object.entries(line.speaking)
            .filter(([name]) => !sameName(name, selfName))
            .sort((a, b) => b[1] - a[1]);
        if (!first || (second && second[1] === first[1])) {
            continue;
        }

        const counts = shown.get(group) ?? new Map<string, number>();
        const person = personName(first[0]);
        counts.set(person, (counts.get(person) ?? 0) + 1);
        shown.set(group, counts);
    }

    return [...shown].flatMap(([group, counts]): GroupName[] => {
        const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
        const [top, next] = [...counts].sort((a, b) => b[1] - a[1]);
        if (!top || top[1] < LEAST_LINES || top[1] / total < LEAST_SHARE) {
            return [];
        }

        return [
            {
                group,
                person: top[0],
                cosine: 0,
                normalised: 0,
                lead: (top[1] - (next?.[1] ?? 0)) / total,
                confidence: Math.min(MOST, (top[1] + 1) / (total + 2)),
                outcome: "guess",
                basis: "call",
            },
        ];
    });
}

/**
 * One name for each voice from its prints and from the call's display. A name from answers or from prints stands; the
 * display names a voice the prints leave open or name only because everybody else was taken. Both for one person raise
 * its confidence.
 */
export function withCallNames(sound: readonly GroupName[], call: readonly GroupName[]): GroupName[] {
    const shown = new Map(call.map((name) => [name.group, name]));
    const named = sound.map((name) => {
        const other = shown.get(name.group);
        shown.delete(name.group);
        if (!other?.person || name.basis === "answered") {
            return name;
        }

        if (name.person === undefined || name.outcome === "unknown" || name.basis === "elimination") {
            return other;
        }

        return sameName(name.person, other.person)
            ? { ...name, confidence: Math.max(name.confidence, other.confidence) }
            : name;
    });
    return [...named, ...shown.values()];
}
