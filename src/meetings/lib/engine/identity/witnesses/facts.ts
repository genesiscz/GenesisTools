import type { SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import type { Presence } from "@genesiscz/utils/transcribe/speakers";
import type { VoiceGroups } from "../../../voice-names";
import { persistent } from "../../evidence/RecordingSupport";
import { LASTING_SECONDS } from "../../evidence/SharedMicrophone";
import type { Hearing } from "../../input/RecordingObservations";
import { lineVoiceLimits } from "../LineVoice";
import { joinSpans } from "./spans";
import type { FactVoice, MeetingFacts, Span } from "./types";

/** The parts of a line where one voice speaks alone. The line's own seconds and samples give the scale between them. */
function aloneIn({ intervals = [], fromSec, toSec }: Hearing): Array<{ voice: string; span: Span }> {
    const first = intervals[0]?.fromSample;
    const last = intervals.at(-1)?.toSample;
    if (first === undefined || last === undefined || last <= first) {
        return [];
    }

    const at = (sample: number) => fromSec + ((sample - first) / (last - first)) * (toSec - fromSec);
    return intervals.flatMap(({ fromSample, toSample, groups, reason }) =>
        groups.length === 1 && reason !== "overlap"
            ? [{ voice: groups[0]!, span: { fromSec: at(fromSample), toSec: at(toSample) } }]
            : []
    );
}

/** Whether the line's own sound took it from this voice: it moved to another one, or it is like none. */
function notItsSound({ movedFrom, main }: Hearing, voice: string): boolean {
    return voice === movedFrom || (voice === main?.group && (main.nearness ?? 1) < lineVoiceLimits.own);
}

/** The voices of a recording with what the witnesses need of them, the one with the most speech first. */
export function factVoices(groups: VoiceGroups, hearings: readonly Hearing[]): FactVoice[] {
    const heard = hearings.filter((row) => row.kind !== "echo");
    const alone = Map.groupBy(
        heard.filter((row) => row.group !== undefined),
        (row) => row.group!
    );
    // A line that its own sound took from a voice says nothing about when that voice speaks.
    const speech = Map.groupBy(
        heard.flatMap((row) => aloneIn(row).filter(({ voice }) => !notItsSound(row, voice))),
        (row) => row.voice
    );
    return [...groups.voices]
        .map(([voice, { seat, seconds }]): FactVoice => {
            const lines = alone.get(voice) ?? [];
            return {
                voice,
                seat,
                seconds,
                lines: [...groups.lines].flatMap(([line, group]) => (group === voice ? [line] : [])),
                speech: joinSpans((speech.get(voice) ?? []).map((row) => row.span)),
                lasting: seconds >= LASTING_SECONDS && persistent(lines),
            };
        })
        .sort((a, b) => b.seconds - a.seconds || a.voice.localeCompare(b.voice));
}

/** When the call window marked exactly one person as speaking, for each person. */
export function markedAlone({ marks, personOf }: Pick<MeetingFacts, "marks" | "personOf">): Map<string, Span[]> {
    const spans = new Map<string, Span[]>();
    const ordered = marks.toSorted((a, b) => a.tSec - b.tSec);
    for (const [at, mark] of ordered.entries()) {
        const people = new Set(mark.speaking.map((name) => personOf(name)));
        const [person] = people;
        if (mark.speakingUnknown || people.size !== 1 || person === undefined) {
            continue;
        }

        const toSec = Math.min(mark.validUntilSec ?? mark.tSec + MARK_SECONDS, ordered[at + 1]?.tSec ?? Infinity);
        const own = spans.get(person) ?? [];
        own.push({ fromSec: mark.tSec, toSec });
        spans.set(person, own);
    }

    return new Map([...spans].map(([person, own]) => [person, joinSpans(own)]));
}

/** A mark without an end counts this long, as `lineEvidence` counts it. */
const MARK_SECONDS = 10;

/** When each person was muted. A reading without a mute list says nothing, and an old list ends after `carrySec`. */
export function mutedSpans(
    marks: readonly SpeakingObservation[],
    personOf: MeetingFacts["personOf"],
    carrySec: number
): Map<string, Span[]> {
    const spans = new Map<string, Array<{ fromSec: number; toSec: number }>>();
    const open = new Map<string, { fromSec: number; toSec: number }>();
    for (const mark of marks.toSorted((a, b) => a.tSec - b.tSec)) {
        const named = (names: readonly string[]) => new Set(names.map((name) => personOf(name)));
        const speaking = named(mark.speakingUnknown ? [] : mark.speaking);
        const muted = mark.muted && named(mark.muted);
        for (const [person, span] of open) {
            if (speaking.has(person) || (muted && !muted.has(person)) || span.toSec < mark.tSec) {
                span.toSec = Math.min(span.toSec, mark.tSec);
                open.delete(person);
            }
        }

        for (const person of muted ?? []) {
            if (person === undefined || speaking.has(person)) {
                continue;
            }

            const span = open.get(person) ?? { fromSec: mark.tSec, toSec: 0 };
            span.toSec = mark.tSec + carrySec;
            if (!open.has(person)) {
                open.set(person, span);
                const own = spans.get(person) ?? [];
                own.push(span);
                spans.set(person, own);
            }
        }
    }

    return new Map([...spans].map(([person, own]) => [person, joinSpans(own)]));
}

/** When each person was in the call. */
export function staySpans(stays: readonly Presence[], personOf: MeetingFacts["personOf"]): Map<string, Span[]> {
    const known = stays.flatMap((stay) => {
        const person = personOf(stay.name);
        return person === undefined ? [] : [{ person, stay }];
    });
    return new Map(
        [...Map.groupBy(known, (row) => row.person)].map(([person, rows]) => [
            person,
            joinSpans(rows.map((row) => row.stay)),
        ])
    );
}
