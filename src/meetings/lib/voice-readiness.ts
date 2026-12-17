import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { isRosterControl } from "@genesiscz/utils/meetings/people";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { roomSeatNames, seatIntervalsFor } from "@genesiscz/utils/meetings/seats";
import {
    groupedOwners,
    meetingVoiceOwner,
    oneNamePerVoiceOwner,
    predictionPrints,
    readVoiceLibrary,
} from "@genesiscz/utils/meetings/voice-library";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { persistent } from "./engine/evidence/RecordingSupport";
import type { Hearing } from "./engine/input/RecordingObservations";
import type { Seat } from "./sound";

export const VOICE_PASS_HISTORY = "suggest findings and questions with voice naming";

export const MICROPHONE_QUESTION = "Who used the room microphone throughout this recording?";

/** Seat context is a recording-level answer. A recurring group is a reason to ask, not permission to set a seat. */
export function microphoneQuestion(record: MeetingRecord, heard: readonly Hearing[]) {
    if (record.seats || record.join || record.recordedBy || record.speakers.assignments?.length) {
        return;
    }
    const people = record.participants.filter((p) => p.from.includes("platform-roster") && !isRosterControl(p.name));
    const speech = heard.filter(
        (h) => h.verified && h.side === "mic" && h.kind === "single" && h.group && h.samples >= 16000
    );
    if (!people.length || !persistent(speech)) {
        return;
    }
    const [owner, other] = people.filter((p) => p.self);
    const preview = toolCommand("meetings seats", record.id);
    const command =
        owner && !other && !owner.name.startsWith("-") && !/\p{Cc}/u.test(owner.name)
            ? ` If only ${owner.name} used it, run ${toolCommand("meetings seats", record.id, "--room-only", owner.name)}.`
            : "";
    return `${MICROPHONE_QUESTION} ${speech.length} microphone passages have measurable speech.${command} Check ${preview} for shared seating or changes, then finish with a new intent.`;
}

export function voiceReadiness(record: MeetingRecord, { seatsHint = true } = {}) {
    const room = roomSeatNames(record.seats).filter((name) => !isRosterControl(name));
    const remote =
        record.seats?.remote
            .filter((row) => !isRosterControl(row.name) && (row.toSec ?? Infinity) > (row.fromSec ?? 0))
            .map((seat) => seat.name) ?? [];
    const seats = room.length + remote.length > 0;
    const attended = [
        ...room,
        ...remote,
        ...(record.attendance?.people
            .filter((stay) => stay.toSec > Math.max(0, stay.fromSec))
            .map((stay) => stay.name) ?? []),
        ...record.participants
            .filter((person) => {
                if (person.self || person.firstSeenSec !== undefined || person.stays?.length) {
                    return true;
                }
                // Older records may only have the source's participants. A calendar invitation alone is not attendance.
                return !record.attendance && (!person.from.length || person.from.some((from) => from !== "calendar"));
            })
            .map((person) => person.name),
    ].filter(
        (name, index, names) => !isRosterControl(name) && names.findIndex((known) => sameName(known, name)) === index
    );
    const view = record.project ? readVoiceLibrary() : undefined;
    const directory = view && groupedOwners(view);
    const enrolled =
        record.project && view
            ? predictionPrints({
                  project: record.project,
                  view,
                  owners: attended.map((name) => meetingVoiceOwner(record, name)),
              }).samples
            : [];
    const occupied = new Set<Seat>();
    const covered = new Set<Seat>();
    // A roster address and a seat name of one voice owner count its samples once, under one name.
    const shownAs = directory ? oneNamePerVoiceOwner(record, attended, directory) : (name: string) => name;
    const people = Object.fromEntries(
        attended.map((name) => {
            const binding = directory?.select(meetingVoiceOwner(record, name));
            const prints = enrolled.filter((s) => directory?.binding(s.owner) === binding);
            if (seats) {
                const ownMic = record.participants.some((person) => person.self && sameName(person.name, name));
                const intervals = record.seats && seatIntervalsFor(record.seats, name);
                const sides = new Set<Seat>(intervals?.map((span) => span.side));
                if (!sides.size && !record.seats?.remote.some((row) => sameName(row.name, name))) {
                    sides.add(ownMic ? "mic" : "call");
                }
                for (const side of sides) {
                    occupied.add(side);
                    if (prints.some((sample) => sample.seat === side)) {
                        covered.add(side);
                    }
                }
            }
            return [shownAs(name), prints.length] as const;
        })
    );
    const samples = Object.values(people).reduce((sum, count) => sum + count, 0);
    const ready = seats && occupied.size > 0 && covered.size === occupied.size;
    const hints: string[] = [];
    if (!seats && seatsHint) {
        hints.push(toolCommand("meetings seats", record.id, "--apply"));
    }
    if (!record.project) {
        hints.push(toolCommand("meetings set", record.id, "--project", "<name>"));
    } else if (!samples || (seats && !ready)) {
        hints.push(toolCommand("meetings voices backfill", "--project", record.project));
    } else if (
        ready &&
        !record.items.some((item) => item.rules.includes(MeetingRule.VoiceEmbedding)) &&
        !record.history.some((event) => event.command === "suggest" && event.change === VOICE_PASS_HISTORY)
    ) {
        hints.push(toolCommand("meetings voices preview", record.id));
    }
    return { seats, samples, people, ready, hints };
}
