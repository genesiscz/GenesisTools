import type { EvidenceSpan, MeetingEvidence, MeetingSourceId } from "@genesiscz/utils/meetings/sources";
import type { EvidenceSegment, SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";

/** One source's evidence, its times on the transcript clock. */
export interface SourceEvidence {
    source: MeetingSourceId;
    evidence: MeetingEvidence;
}

type SpanFact = "channels" | "speaking";
type OwnedSpan = EvidenceSpan & { source: MeetingSourceId };

const WHOLE: EvidenceSpan = { fromSec: Number.NEGATIVE_INFINITY, toSec: Number.POSITIVE_INFINITY };
/** How long a reading without its own end counts (`lineEvidence` in transcribe/evidence.ts). */
const READING_VALID_SEC = 10;
/** A source that saves only changes can be silent while one person speaks. This long is no speech, it is a hole. */
const LONG_SILENCE_SEC = 600;

/** The spans in time order, with those that touch or overlap made one. */
export function united(spans: readonly EvidenceSpan[]): EvidenceSpan[] {
    const out: EvidenceSpan[] = [];

    for (const span of spans.filter((one) => one.toSec > one.fromSec).toSorted((a, b) => a.fromSec - b.fromSec)) {
        const last = out.at(-1);

        if (last && span.fromSec <= last.toSec) {
            last.toSec = Math.max(last.toSec, span.toSec);
        } else {
            out.push({ ...span });
        }
    }

    return out;
}

/** What `spans` hold outside `taken`; both in any order. */
export function without(spans: readonly EvidenceSpan[], taken: readonly EvidenceSpan[]): EvidenceSpan[] {
    let left = united(spans);

    for (const cut of united(taken)) {
        left = left.flatMap((span) =>
            [
                { fromSec: span.fromSec, toSec: Math.min(span.toSec, cut.fromSec) },
                { fromSec: Math.max(span.fromSec, cut.toSec), toSec: span.toSec },
            ].filter((one) => one.toSec > one.fromSec)
        );
    }

    return left;
}

/** The readings from a failed one to the next that worked: the source looked and saw nothing, so another may answer. */
function failedSpans(readings: readonly SpeakingObservation[]): EvidenceSpan[] {
    return readings.flatMap((reading, index) => {
        if (!reading.speakingUnknown || readings[index - 1]?.speakingUnknown) {
            return [];
        }

        const next = readings.slice(index + 1).find((one) => !one.speakingUnknown);
        return [{ fromSec: reading.tSec, toSec: next?.tSec ?? WHOLE.toSec }];
    });
}

export function byTime(readings: readonly SpeakingObservation[]): SpeakingObservation[] {
    return readings.toSorted((a, b) => a.tSec - b.tSec);
}

/**
 * Where a source that saves only changes saved none for so long that nothing is known, up to `endSec`, the end of the
 * meeting. A failed read is no silence.
 */
export function longSilences(evidence: MeetingEvidence, endSec: number): EvidenceSpan[] {
    if (evidence.coverage?.speaking) {
        return [];
    }

    const readings = byTime(evidence.speaking);
    return [
        { fromSec: 0, toSec: readings[0]?.tSec ?? endSec },
        ...readings.flatMap((reading, index) =>
            reading.speakingUnknown
                ? []
                : [{ fromSec: validUntil(reading), toSec: readings[index + 1]?.tSec ?? endSec }]
        ),
    ].filter(({ fromSec, toSec }) => toSec - fromSec >= LONG_SILENCE_SEC);
}

/**
 * Where a source answers a fact of a meeting that ends at `endSec`; the whole of time for a source that covers the
 * meeting by its nature, without the holes it left. A source with none of the fact answers nowhere.
 */
export function answered(evidence: MeetingEvidence, fact: SpanFact, endSec: number): EvidenceSpan[] {
    const stated = evidence.coverage?.[fact];

    if (fact === "channels") {
        return united(stated ?? (evidence.segments.length > 0 ? [WHOLE] : []));
    }

    return without(stated ?? (evidence.speaking.length > 0 ? [WHOLE] : []), [
        ...failedSpans(byTime(evidence.speaking)),
        ...longSilences(evidence, endSec),
    ]);
}

/** The parts of a fact in the order they are asked; a source the setting does not name comes last. */
function ranked(parts: readonly SourceEvidence[], prefer: readonly MeetingSourceId[]): SourceEvidence[] {
    const rank = (part: SourceEvidence) => {
        const at = prefer.indexOf(part.source);
        return at < 0 ? prefer.length : at;
    };
    return parts.toSorted((a, b) => rank(a) - rank(b));
}

/** Which source answers when: each one takes what its predecessors left open. */
function shared(
    parts: readonly SourceEvidence[],
    fact: SpanFact,
    endSec: number
): Array<{ part: SourceEvidence; spans: EvidenceSpan[] }> {
    const taken: EvidenceSpan[] = [];
    return parts.map((part) => {
        const spans = without(answered(part.evidence, fact, endSec), taken);
        taken.push(...spans);
        return { part, spans };
    });
}

function segmentsIn(segments: readonly EvidenceSegment[], spans: readonly EvidenceSpan[]): EvidenceSegment[] {
    return segments.flatMap((segment) =>
        spans.flatMap((span) => {
            const startSec = Math.max(segment.startSec, span.fromSec);
            const endSec = Math.min(segment.endSec, span.toSec);

            if (startSec === segment.startSec && endSec === segment.endSec) {
                return [segment];
            }

            return endSec > startSec ? [{ ...segment, startSec, endSec }] : [];
        })
    );
}

export function validUntil(reading: SpeakingObservation): number {
    return reading.validUntilSec ?? reading.tSec + READING_VALID_SEC;
}

/** The reading, ended at `toSec`: after it another source answers. */
function endedAt(reading: SpeakingObservation, toSec: number): SpeakingObservation {
    return validUntil(reading) > toSec ? { ...reading, validUntilSec: toSec } : reading;
}

/**
 * A source's readings inside its spans. A source stores changes only, so what it saw before a span still holds at the
 * span's start: that reading moves to the start. Its first place is outside the spans, so it stands in the list once.
 * Its mute list is news from its own time only, so it goes to `told` with that time and not with the moved reading.
 */
function readingsIn(readings: readonly SpeakingObservation[], spans: readonly EvidenceSpan[]) {
    const known = byTime(readings).filter((reading) => !reading.speakingUnknown);
    const told: SpeakingObservation[] = [];
    const answers = spans.flatMap((span) => {
        const inside = known.filter((reading) => reading.tSec >= span.fromSec && reading.tSec < span.toSec);
        const before = known.findLast((reading) => reading.tSec < span.fromSec);
        const held: SpeakingObservation[] = [];

        if (before && inside[0]?.tSec !== span.fromSec && validUntil(before) > span.fromSec) {
            const { muted, ...rest } = before;
            held.push({ ...rest, tSec: span.fromSec, validUntilSec: validUntil(before) });

            if (muted) {
                told.push({ tSec: before.tSec, speaking: [], muted });
            }
        }

        return [...held, ...inside].map((reading) => endedAt(reading, span.toSec));
    });
    return { answers, told };
}

/**
 * The failed readings of the preferred source where no other source answered, so a reader still sees "not read" and its
 * reason there. A failed stretch that is answered only at its start goes on as failed from where the answer ends.
 */
function failuresLeft(readings: readonly SpeakingObservation[], open: readonly EvidenceSpan[]): SpeakingObservation[] {
    const sorted = byTime(readings);
    const failed = sorted.filter((reading) => reading.speakingUnknown);
    return failedSpans(sorted).flatMap((stretch) =>
        without([stretch], without([WHOLE], open)).flatMap((span) => {
            const inside = failed.filter((reading) => reading.tSec >= span.fromSec && reading.tSec < span.toSec);
            const before = failed.findLast((reading) => reading.tSec < span.fromSec);
            const goesOn: SpeakingObservation[] = [];

            // Its mute list is news from its own time only: repeated here, the list would count as read again.
            if (before && inside[0]?.tSec !== span.fromSec && validUntil(before) > span.fromSec) {
                const { muted: _told, ...rest } = before;
                goesOn.push({ ...rest, tSec: span.fromSec, validUntilSec: validUntil(before) });
            }

            return [...goesOn, ...inside].map((reading) => endedAt(reading, span.toSec));
        })
    );
}

/**
 * The readings, with the mute lists that no reading of the result carries: of the failed readings that another source
 * answered (a failed reading often still read who is muted), and of a reading that was moved to a span's start. The list
 * keeps its own time: the reading that holds then is split there.
 */
function withMutesOf(
    lists: readonly SpeakingObservation[],
    readings: readonly SpeakingObservation[]
): SpeakingObservation[] {
    const result = [...readings];

    for (const { tSec, muted, reason, speakingUnknown } of byTime(lists)) {
        if (!muted) {
            continue;
        }

        const from = result.findIndex((reading) => reading.tSec >= tSec);
        const at = from < 0 ? result.length : from;
        const same = result[at];

        if (same?.tSec === tSec) {
            result[at] = same.muted ? same : { ...same, muted };
            continue;
        }

        const held = result[at - 1];

        if (held && validUntil(held) > tSec) {
            result[at - 1] = { ...held, validUntilSec: tSec };
            const continuesSec = held.continuesSec ?? held.tSec;
            result.splice(at, 0, { ...held, tSec, validUntilSec: validUntil(held), muted, continuesSec });
        } else {
            // Nothing says who spoke then, so the list stands alone.
            const failed = speakingUnknown ? { speakingUnknown, reason } : {};
            result.splice(at, 0, { tSec, speaking: [], ...failed, validUntilSec: tSec, muted });
        }
    }

    return result;
}

/** The time that the evidence speaks about, so an origin never names a second before the start or after the end. */
function boundsOf(parts: readonly SourceEvidence[]): EvidenceSpan {
    const spans = parts.flatMap(({ evidence }) => [
        ...evidence.segments.map((segment) => ({ fromSec: segment.startSec, toSec: segment.endSec })),
        ...evidence.speaking.map((reading) => ({ fromSec: reading.tSec, toSec: validUntil(reading) })),
        ...(evidence.coverage?.channels ?? []),
        ...(evidence.coverage?.speaking ?? []),
    ]);
    return {
        fromSec: spans.reduce((least, span) => Math.min(least, span.fromSec), 0),
        toSec: spans.reduce((most, span) => Math.max(most, span.toSec), 0),
    };
}

function originsOf(given: ReturnType<typeof shared>, bounds: EvidenceSpan): OwnedSpan[] {
    return given
        .flatMap(({ part, spans }) =>
            spans.map((span) => ({
                fromSec: Math.max(span.fromSec, bounds.fromSec),
                toSec: Math.min(span.toSec, bounds.toSec),
                source: part.source,
            }))
        )
        .filter((span) => span.toSec > span.fromSec)
        .sort((a, b) => a.fromSec - b.fromSec);
}

/**
 * The evidence of every source of a meeting as one. `parts[0]` is the source that owns the lines: what is not a fact of
 * time (the user's name, the platform, the audio) comes from it, and from the next source only where it has none. Each
 * fact of time comes from the preferred source where that one covers the meeting, and the others fill its gaps. Two
 * readings of one moment are never both kept, because the rules count readings and both sources read the same window.
 * When only the owner of the lines gives something, its own object comes back.
 */
export function combinedEvidence(
    parts: readonly SourceEvidence[],
    prefer: Record<SpanFact, readonly MeetingSourceId[]>
): MeetingEvidence | null {
    const owner = parts[0];

    if (!owner) {
        return null;
    }

    const bounds = boundsOf(parts);
    const channels = shared(ranked(parts, prefer.channels), "channels", bounds.toSec);
    const speakers = ranked(parts, prefer.speaking);
    const speaking = shared(speakers, "speaking", bounds.toSec);
    const participants = parts.find((part) => part.evidence.participants?.length);
    const platform = parts.find((part) => part.evidence.platform);
    const selfName = parts.find((part) => part.evidence.selfName);
    const givers = new Set<SourceEvidence>([
        ...[...channels, ...speaking].flatMap(({ part, spans }) => (spans.length > 0 ? [part] : [])),
        ...[participants, platform, selfName].flatMap((part) => (part ? [part] : [])),
    ]);
    givers.delete(owner);

    if (givers.size === 0) {
        return owner.evidence;
    }

    const moved = speaking.map(({ part, spans }) => readingsIn(part.evidence.speaking, spans));
    const answers = moved.flatMap((one) => one.answers);
    const first = speakers.find((part) => part.evidence.speaking.length > 0)?.evidence.speaking ?? [];
    const open = without(
        [WHOLE],
        speaking.flatMap(({ spans }) => spans)
    );
    const failures = failuresLeft(first, open);
    const settled = first.filter(
        (reading) => reading.speakingUnknown && !failures.some((one) => one.tSec === reading.tSec)
    );
    const covered = (given: ReturnType<typeof shared>) => {
        const spans = united(given.flatMap((one) => one.spans));
        return spans[0]?.fromSec === WHOLE.fromSec && spans[0].toSec === WHOLE.toSec
            ? undefined
            : spans.map((span) => ({
                  fromSec: Math.max(span.fromSec, bounds.fromSec),
                  toSec: Math.min(span.toSec, bounds.toSec),
              }));
    };
    const coverage = { channels: covered(channels), speaking: covered(speaking) };
    const origins = { channels: originsOf(channels, bounds), speaking: originsOf(speaking, bounds) };
    const { coverage: _owners, ...base } = owner.evidence;
    return {
        ...base,
        ...(selfName ? { selfName: selfName.evidence.selfName } : {}),
        ...(platform ? { platform: platform.evidence.platform } : {}),
        segments: channels
            .flatMap(({ part, spans }) => segmentsIn(part.evidence.segments, spans))
            .sort((a, b) => a.startSec - b.startSec),
        speaking: withMutesOf([...settled, ...moved.flatMap((one) => one.told)], byTime([...answers, ...failures])),
        ...(participants ? { participants: participants.evidence.participants } : {}),
        files: parts.filter((part) => part === owner || givers.has(part)).flatMap((part) => part.evidence.files),
        ...(coverage.channels || coverage.speaking
            ? {
                  coverage: {
                      ...(coverage.channels ? { channels: coverage.channels } : {}),
                      ...(coverage.speaking ? { speaking: coverage.speaking } : {}),
                  },
              }
            : {}),
        origins: {
            ...(origins.channels.length > 0 ? { channels: origins.channels } : {}),
            ...(origins.speaking.length > 0 ? { speaking: origins.speaking } : {}),
            ...(participants && participants !== owner
                ? { participants: [{ ...bounds, source: participants.source }] }
                : {}),
        },
    };
}
