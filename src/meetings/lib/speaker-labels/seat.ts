import { DEFAULT_APPLY_ABOVE } from "@genesiscz/utils/meetings/config";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { Seat } from "../sound";
import type { LabelContext, LineLabel, SpeakerLabeler } from "./types";

export const ATTENDANCE_CONFIDENCE = 0.95;
export const ENERGY_MIC_LEANS = 0.7;
export const ENERGY_CALL_LEANS = 0.5;
/** What a lone seat is worth where the source heard another voice and no saved sound can say who is right. */
export const UNHEARD_SEAT_CONFIDENCE = 0.6;

/** A sole occupant identifies the speaker only as far as the calibrated audio identifies their seat. */
export function seatConfidence({
    seat,
    energyMic,
    applyAbove = DEFAULT_APPLY_ABOVE,
}: {
    seat: Seat;
    energyMic?: number;
    applyAbove?: number;
}): number | undefined {
    if (energyMic === undefined) {
        return ATTENDANCE_CONFIDENCE;
    }

    if (energyMic === ENERGY_CALL_LEANS || (seat === "mic") !== energyMic > ENERGY_CALL_LEANS) {
        return undefined;
    }

    if (seat === "mic" && energyMic < ENERGY_MIC_LEANS) {
        // At a zero apply threshold every named answer applies, so leave this one unnamed.
        return applyAbove > 0 ? Math.min(energyMic, Math.max(0, Math.round(applyAbove * 100) - 1) / 100) : undefined;
    }

    return ATTENDANCE_CONFIDENCE;
}

/**
 * Whether the source names another voice than the seat's one person: an attendee by name, or a second label beside the
 * one that holds most lines of the seat. Measured sound settles that. Without it, it stays a doubt.
 */
function otherVoice(context: LabelContext): (line: LabelContext["lines"][number], person: string) => boolean {
    const counts = new Map<Seat, Map<string, number>>();

    for (const { seat, sourceLabel } of context.lines) {
        if (sourceLabel) {
            const labels = counts.get(seat) ?? new Map<string, number>();
            labels.set(sourceLabel, (labels.get(sourceLabel) ?? 0) + 1);
            counts.set(seat, labels);
        }
    }

    const main = new Map([...counts].map(([seat, labels]) => [seat, [...labels].sort((a, b) => b[1] - a[1])[0]![0]]));

    return ({ seat, sourceLabel }, person) => {
        if (!sourceLabel || sameName(sourceLabel, person)) {
            return false;
        }

        return main.get(seat) !== sourceLabel || context.attended.some((stay) => sameName(stay.person, sourceLabel));
    };
}

export const seatLabeler: SpeakerLabeler = {
    id: "seat",
    rule: MeetingRule.Attendance,
    async propose(context) {
        const heardAnother = otherVoice(context);

        return context.lines.map((line): LineLabel => {
            const stays = context.attended.filter(
                (stay) => stay.seat === line.seat && stay.fromSec < line.toSec && stay.toSec > line.fromSec
            );
            const people = stays
                .map((stay) => stay.person)
                .filter((person, index, names) => names.findIndex((other) => sameName(person, other)) === index);
            let through = line.fromSec;

            for (const stay of [...stays].sort((a, b) => a.fromSec - b.fromSec)) {
                if (stay.fromSec <= through) {
                    through = Math.max(through, stay.toSec);
                }
            }

            const measured = seatConfidence({
                seat: line.seat,
                energyMic: line.energyMic,
                applyAbove: context.applyAbove,
            });
            const confidence =
                line.energyMic === undefined && people.length === 1 && heardAnother(line, people[0]!)
                    ? UNHEARD_SEAT_CONFIDENCE
                    : measured;
            const person =
                people.length === 1 &&
                through >= line.toSec &&
                confidence !== undefined &&
                (!line.eligible || (line.eligible.length === 1 && sameName(line.eligible[0]!, people[0]!)))
                    ? people[0]
                    : undefined;
            return {
                labeler: "seat",
                index: line.index,
                seat: line.seat,
                ...(person ? { person } : {}),
                ...(person && line.rosterOnly ? { reviewOnly: true } : {}),
                ...(person && confidence !== ATTENDANCE_CONFIDENCE ? { score: confidence } : {}),
                reason: person ? "seat-of-one" : people.length > 1 ? "seat-shared" : "seat-unknown",
            };
        });
    },
};
