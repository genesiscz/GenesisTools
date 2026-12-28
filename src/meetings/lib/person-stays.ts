import { isRosterControl } from "@genesiscz/utils/meetings/people";
import type { MeetingParticipant, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { activeSeatPeople } from "@genesiscz/utils/meetings/seats";
import type { LineEvidence, SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import { type Presence, sameName } from "@genesiscz/utils/transcribe/speakers";
import type { IdentifiedDeparture } from "./departure";

type Stay = NonNullable<MeetingParticipant["stays"]>[number];

/** Old records stored an inferred leave's source in the join source. */
export function stayLeaveSource(stay: Stay): Stay["source"] | undefined {
    return (
        stay.leaveSource ??
        (stay.toSec !== undefined && (stay.source === "goodbye" || stay.source === "silence") ? stay.source : undefined)
    );
}

/** Re-evaluate inferred ends against the original join, including records predating leaveSource. */
function beforeInferredLeave(stay: Stay): Stay {
    const source = stayLeaveSource(stay);
    return source === "goodbye" || source === "silence"
        ? {
              fromSec: stay.fromSec,
              source: stay.leaveSource === undefined ? "platform-roster" : stay.source,
              confidence: 1,
          }
        : stay;
}

/** A stay a person's presence starts from; `inexactEnd` when the platform did not record the leave exactly. */
interface BaselineStay {
    stay: Stay;
    inexactEnd?: boolean;
}

/**
 * When the roster was read for the first time. The recording user is in the call as long as it is recorded, so the
 * reading that first shows them is the first one, and it says nothing about when the people on it joined.
 */
function firstRosterSec(record: MeetingRecord): number {
    return record.participants.find((person) => person.self)?.firstSeenSec ?? 0;
}

/**
 * The stays a person's presence starts from, one rule for every reader (the stored stays, the opened meeting's
 * presence, the answers a question offers): their hand-corrected stays, else the platform's attendance, else their
 * stored stays, else from when the roster first saw them. Undefined when the record knows nothing of them.
 */
export function baselineStays(record: MeetingRecord, name: string): BaselineStay[] | undefined {
    const person = record.participants.find((one) => sameName(one.name, name));
    const attendance = record.attendance?.people.filter((stay) => sameName(stay.name, name));

    if (attendance?.length && !person?.stays?.some((stay) => stay.source === "hand")) {
        return attendance.flatMap((stay) =>
            stay.toSec <= 0
                ? []
                : [
                      {
                          stay: {
                              fromSec: Math.max(0, stay.fromSec),
                              toSec: stay.toSec,
                              source: "attendance" as const,
                              leaveSource: "attendance" as const,
                              confidence: 1,
                          },
                          ...(stay.leftAtExact === false ? { inexactEnd: true } : {}),
                      },
                  ]
        );
    }

    const started = (stay: Stay): Stay =>
        stay.source === "platform-roster" && stay.fromSec <= firstRosterSec(record) ? { ...stay, fromSec: 0 } : stay;

    if (person?.stays) {
        return person.stays.map(started).map((stay) => ({
            stay:
                stay.toSec !== undefined &&
                (stay.source === "hand" || stay.source === "attendance") &&
                !stay.leaveSource
                    ? { ...stay, leaveSource: stay.source, confidence: stay.confidence ?? 1 }
                    : stay,
        }));
    }

    return person?.firstSeenSec === undefined
        ? undefined
        : [{ stay: started({ fromSec: person.firstSeenSec, source: "platform-roster", confidence: 1 }) }];
}

/**
 * A person's stays. `inexactEnds` holds the stays (by identity) that still end where the platform bounded an
 * attendance leave it did not record exactly; an inferred departure that ends one earlier takes it out. It is not
 * stored with the stays.
 */
export interface PersonStays {
    name: string;
    self?: boolean;
    stays: Stay[];
    inexactEnds?: ReadonlySet<Stay>;
}

/** What can show that somebody is still in the call. */
interface LaterSpeech {
    record: MeetingRecord;
    lines?: readonly LineEvidence[];
    speaking?: readonly SpeakingObservation[];
    matchedVoices?: ReadonlyMap<number, string>;
    /** The matches that are sure by themselves (`matchedCallVoices` with `sure`). */
    sureVoices?: ReadonlyMap<number, string>;
}

/** A voice match from this score on is sure enough to say by itself that somebody is still there. */
export const SURE_VOICE = 0.8;

/**
 * A person's voice after their own label ended with a goodbye must be heard over more than this: somebody can play a
 * recording of it into the call.
 */
const PLAYED_BACK_SEC = 300;

/** Whether nothing later in the meeting contradicts that the person left at `event`. */
export function leaveHolds(event: IdentifiedDeparture, options: LaterSpeech): boolean {
    const after = event.atSec + 5;
    const { name } = event;
    if (event.reason !== "label-ended") {
        return !speechAfter({ ...options, name, after });
    }

    // Every voice match that is sure counts in one span, a saved one too; a weaker one vetoes nothing here.
    const heard = (options.lines ?? []).filter((line) => {
        const person = options.sureVoices?.get(line.index) ?? sureStoredVoice(options.record, line);
        return line.startSec > after && person !== undefined && sameName(person, name);
    });
    const span = heard.length > 0 ? heard.at(-1)!.endSec - heard[0]!.startSec : 0;
    return span <= PLAYED_BACK_SEC && !speechAfter({ ...options, name, after, voices: "ignored" });
}

function storedMatch(record: MeetingRecord, line: LineEvidence) {
    return line.voice ?? record.evidence?.voice?.lines[String(line.index)];
}

/** The person of a saved voice match of the line, when the match is sure by itself. */
function sureStoredVoice(record: MeetingRecord, line: LineEvidence): string | undefined {
    const match = storedMatch(record, line);
    const score = match?.candidates.find((one) => one.person === match.person)?.score;
    return match?.quality === "matched" && score !== undefined && score >= SURE_VOICE ? match.person : undefined;
}

/** Read individual indicator times when available: two reads can fall inside one transcript line. */
export function speechAfter(
    options: LaterSpeech & {
        name: string;
        after: number;
        /** "ignored": only what the call showed and what was confirmed counts, the caller weighs the voices itself. */
        voices?: "ignored";
    }
): boolean {
    const { record, name, after } = options;
    const laterRead = options.speaking
        ? options.speaking.some(
              (read) => read.tSec > after && !read.speakingUnknown && read.speaking.some((one) => sameName(one, name))
          )
        : options.lines?.some(
              (line) =>
                  line.startSec > after &&
                  !line.speakingUnknown &&
                  Object.keys(line.speaking).some((one) => sameName(one, name))
          );
    return (
        Boolean(laterRead) ||
        record.items.some(
            (item) =>
                item.kind === "speaker-range" &&
                item.status === "confirmed" &&
                item.speaker &&
                sameName(item.speaker, name) &&
                item.toSec > after
        ) ||
        Boolean(
            options.voices !== "ignored" &&
                options.lines?.some((line) => {
                    const match = storedMatch(record, line);
                    const person =
                        options.matchedVoices?.get(line.index) ??
                        (match?.quality === "matched" ? match.person : undefined);
                    return line.startSec > after && person && sameName(person, name);
                })
        )
    );
}

/** Whether the record's stays put a person in the call at a time; true when it knows nothing of them. */
export function storedPresentAt(record: MeetingRecord, name: string, sec: number): boolean {
    const stays = baselineStays(record, name);
    return (
        stays === undefined ||
        stays.some(({ stay }) => sec >= stay.fromSec && (stay.toSec === undefined || sec < stay.toSec))
    );
}

/** Consumes resolved identities. Later observed speech vetoes the inferred departure. */
export function personStays(options: {
    record: MeetingRecord;
    durationSec: number;
    lines?: readonly LineEvidence[];
    speaking?: readonly SpeakingObservation[];
    departures?: readonly IdentifiedDeparture[];
    matchedVoices?: ReadonlyMap<number, string>;
    sureVoices?: ReadonlyMap<number, string>;
    silenceMinutes?: number;
    callSilent?: readonly { fromSec: number; toSec: number }[];
}): PersonStays[] {
    return options.record.participants.map((person) => {
        const baseline = baselineStays(options.record, person.name) ?? [];
        const stays: Stay[] = baseline.map(({ stay }) => ({ ...(options.lines ? beforeInferredLeave(stay) : stay) }));
        // An open stay, or one whose end the platform only bounded (`leftAtExact: false`), may end at an inferred
        // departure before that bound; an exact attendance leave stays as recorded.
        const inexact = new Set(stays.filter((_, index) => baseline[index]?.inexactEnd));
        const endable = (stay: Stay, atSec: number) =>
            stay.fromSec <= atSec && (stay.toSec === undefined || (inexact.has(stay) && atSec < stay.toSec));
        const laterEvidence = (after: number) => speechAfter({ ...options, name: person.name, after });
        for (const event of options.departures ?? []) {
            if (!sameName(event.name, person.name)) {
                continue;
            }
            if (!leaveHolds(event, options)) {
                continue;
            }
            const stay = stays.findLast((one) => endable(one, event.atSec));
            if (stay) {
                inexact.delete(stay);
                stay.toSec = event.atSec;
                stay.leaveSource = event.reason === "attendance" ? "attendance" : "goodbye";
                if (event.recordingProof) {
                    stay.recordingProof = event.recordingProof;
                }
                stay.confidence = event.confidence ?? (event.reason === "attendance" ? 1 : 0.8);
            }
        }
        if (options.silenceMinutes && options.callSilent?.length && !person.self) {
            const lastSec = options.speaking
                ? options.speaking.findLast(
                      (read) => !read.speakingUnknown && read.speaking.some((name) => sameName(name, person.name))
                  )?.tSec
                : options.lines?.findLast(
                      (line) =>
                          !line.speakingUnknown &&
                          Object.keys(line.speaking).some((name) => sameName(name, person.name))
                  )?.endSec;
            if (
                lastSec !== undefined &&
                !(
                    options.record.seats &&
                    activeSeatPeople({ seats: options.record.seats, atSec: lastSec }).room.some((name) =>
                        sameName(name, person.name)
                    )
                )
            ) {
                const stay = stays.findLast((one) => endable(one, lastSec));
                const until = lastSec + options.silenceMinutes * 60;
                const quiet = options.callSilent.find((span) => span.fromSec <= lastSec + 5 && span.toSec >= until);
                if (stay && quiet && options.durationSec >= until && !laterEvidence(lastSec + 5)) {
                    // A read inside a transcript line is not the end of that speech: keep the departure at the line's
                    // end, but never past the start of the call's silence (a line's span can run to the next line).
                    const lineEnd = Math.max(
                        lastSec,
                        ...(options.lines ?? [])
                            .filter((line) => line.startSec <= lastSec && lastSec < line.endSec)
                            .map((line) => line.endSec)
                    );
                    // An inexact attendance bound may only be shortened: the inferred leave never runs past it.
                    // A bound the silence cannot shorten keeps its own end, source and inexact mark.
                    const leaveSec = Math.max(lastSec, Math.min(lineEnd, quiet.fromSec));
                    if (stay.toSec === undefined || leaveSec < stay.toSec) {
                        inexact.delete(stay);
                        stay.toSec = leaveSec;
                        stay.leaveSource = "silence";
                        stay.confidence = 0.5;
                    }
                }
            }
        }
        return { name: person.name, self: person.self, stays, ...(inexact.size > 0 ? { inexactEnds: inexact } : {}) };
    });
}

export function rosterPresence(
    record: MeetingRecord,
    durationSec: number,
    options?: { rederiveLeaves: boolean }
): Presence[] {
    return personStays({ record, durationSec })
        .filter((person) => !isRosterControl(person.name))
        .flatMap((person) =>
            person.stays.map((stay) =>
                presenceOf(person, options?.rederiveLeaves ? beforeInferredLeave(stay) : stay, durationSec)
            )
        );
}

/**
 * One stay as presence. A stay with no end runs to `durationSec`, an artificial bound, and a stay that still ends at
 * the platform's inexact leave (`inexactEnds`) ends at a bound too: both are marked `leftAtExact: false`, so a
 * departure resolver does not read that bound as a recorded leave.
 */
export function presenceOf(
    person: { name: string; self?: boolean; inexactEnds?: ReadonlySet<Stay> },
    stay: Stay,
    durationSec: number
): Presence {
    return {
        name: person.name,
        self: person.self,
        fromSec: stay.fromSec,
        toSec: stay.toSec ?? durationSec,
        ...(stay.toSec === undefined || person.inexactEnds?.has(stay) ? { leftAtExact: false } : {}),
    };
}
