import { containsSamples, type PhysicalSpan } from "../signal/VerifiedPcm";
import type { AnonymousTurn } from "./turns";

interface TurnWord {
    readonly id: string;
    readonly text: string;
    readonly timing?: PhysicalSpan;
}

interface TurnMask extends PhysicalSpan {
    readonly kind: "echo" | "playback" | "unknown";
}

/** Keep word addresses and text verbatim. These assignments carry no authority to enroll a voice. */
export function alignTurns({
    line,
    turns,
    masks,
}: {
    line: PhysicalSpan & { readonly words: readonly TurnWord[] };
    turns: readonly AnonymousTurn[];
    masks: readonly TurnMask[];
}) {
    const hits = (span: PhysicalSpan) => (turn: PhysicalSpan) =>
        turn.fromSample < span.toSample && turn.toSample > span.fromSample;
    const groupsFor = (span: PhysicalSpan) => [...new Set(turns.filter(hits(span)).map((t) => t.group))].sort();
    const groups = groupsFor(line);
    const addresses = Map.groupBy(line.words, (w) => w.id);
    const clockKey = (w: TurnWord) => w.timing && `${w.timing.fromSample}/${w.timing.toSample}`;
    const times = Map.groupBy(line.words, clockKey);
    const words = line.words.map((word) => {
        const time = word.timing;
        if (
            !word.id ||
            !time ||
            !containsSamples(line, time) ||
            addresses.get(word.id)?.length !== 1 ||
            times.get(clockKey(word))?.length !== 1
        ) {
            return { ...word, groups, status: "unmeasured" as const };
        }

        const possible = groupsFor(time);
        const mask = masks.find(hits(time));
        const full = turns.some((t) => t.fromSample <= time.fromSample && t.toSample >= time.toSample);
        const status = possible.length > 1 ? "mixed" : (mask?.kind ?? (full ? "aligned" : "unresolved"));
        return { ...word, groups: possible, status };
    });
    const counts = { addressed: words.length, aligned: 0, mixed: 0, unmeasured: 0, withheld: 0 };
    for (const { status } of words) {
        if (status === "aligned" || status === "mixed" || status === "unmeasured") {
            counts[status]++;
        } else {
            counts.withheld++;
        }
    }
    return { groups, mixed: groups.length > 1, words, counts };
}
