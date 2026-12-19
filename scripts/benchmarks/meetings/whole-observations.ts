import assert from "node:assert/strict";
import { sha256Json } from "@genesiscz/utils/hash";
import { listenPads } from "@genesiscz/utils/meetings/config";
import { nameKey } from "@genesiscz/utils/meetings/people";
import { strongestRange } from "@genesiscz/utils/meetings/range-strength";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import type { Hearing } from "../../../src/meetings/lib/engine/input/RecordingObservations";
import { questionClip } from "../../../src/meetings/lib/listen-clips";
import type { OpenedMeeting } from "../../../src/meetings/lib/opened-meeting";
import { reviewEvidenceOf } from "../../../src/meetings/lib/questions";
import { seatSupportsName } from "../../../src/meetings/lib/speaker-eligibility";
import { LineSpeakers } from "../../../src/meetings/lib/speaker-evidence";
import type { Observation } from "../../../src/meetings/lib/testing/behavior-driver";
import { visibleGuess } from "./whole-score";

interface Range {
    label: string;
    fromSec: number;
    toSec: number;
    evidence?: Record<string, unknown>;
}

/** Reconstruct the addressed rows independently of the preview's presentation flags. */
export function rangeCovers(range: Range, index: number, label: string, from: number | undefined) {
    const at = range.evidence?.transcriptLine;
    return (
        from !== undefined &&
        range.label === label &&
        range.fromSec <= from &&
        range.toSec >= from &&
        (range.fromSec !== range.toSec || typeof at !== "number" || at === index)
    );
}

/** Check what the reader receives, including the absence of an owner. No document text escapes. */
export function publishedActions(markdown: string) {
    const block = markdown.split("\n## Action items\n")[1]?.split("\n## ")[0];
    assert.ok(block, "Missing action section");
    const rows = block.split("\n").filter((row) => row.startsWith("- "));
    assert.ok(
        rows.every(
            (row) => row.includes("(**Owner** ") && row.includes(" · **Due** ") && /#transcript-line-\d+\)/.test(row)
        ),
        "Action lacks a source or ownership field"
    );
    const transcript = markdown.split("\n## Transcript\n")[1];
    assert.ok(transcript, "Missing published transcript");
    const headings = transcript.split("\n").filter((line) => /^\*\*.+\*\* · /.test(line));
    const unassigned = rows.filter((row) => row.includes("(**Owner** unassigned · ")).length;
    return {
        count: rows.length,
        unassigned,
        headings: headings.length,
        automatic: headings.filter((line) => line.includes("** · automatic · ")).length,
        unknown: headings.filter((line) => line.startsWith("**Unknown speaker**")).length,
    };
}

const knownRules = new Set<string>(Object.values(MeetingRule));

/** Record the winning saved range, plus a separate reconstruction of the physical evidence.
 * Roster addresses are anonymous and unique within this recording only.
 */
export async function observeSpeakers({
    opened,
    record,
    saved,
    observed,
    hearings,
}: {
    hearings?: readonly Hearing[];
    opened: OpenedMeeting;
    record: MeetingRecord;
    saved: MeetingRecord;
    observed: Observation;
}) {
    const source = await opened.meeting();
    const evidence = await opened.evidence();
    const presence = await opened.presence();
    const facts = lineEvidence(
        source.transcript,
        evidence ?? { segments: [], speaking: [] },
        presence,
        (await opened.energy()).share
    );
    const byIndex = new Map(facts.map((line) => [line.index, line]));
    const speakers = new LineSpeakers({
        lines: facts,
        record,
        meeting: source,
        devices: opened.roomDevices,
        presence,
        selfName: evidence?.selfName ?? record.participants.find((p) => p.self)?.name,
    });
    const roster = record.participants.map((p) => nameKey(p.name));
    const slot = (name?: string | null) => {
        if (!name) {
            return null;
        }
        const key = nameKey(name);
        const first = roster.indexOf(key);
        return first >= 0 && roster.lastIndexOf(key) === first ? first : null;
    };
    const labels = [...new Set(source.transcript.map((entry) => entry.speaker))];
    const lines = new TranscriptLines(source.transcript);
    const pending = saved.items.filter((item) => item.status === "suggested");
    const open = pending.filter((item) => item.kind === "question");
    const hearingAt = new Map(hearings?.map((row) => [row.index, row]));
    const reviews = open.map(reviewEvidenceOf);
    // Resolve point ranges, target lines and the actual representative the same way as listen.
    // These are one planned play per prompt, before any optional replays or file-end clipping.
    const listen = (await opened.config()).global.playback.listen;
    const pads = listenPads(listen) ?? { beforeSec: 0, afterSec: 0 };
    const clips = open.map((question) => questionClip({ record: saved, question, transcript: lines, listen, pads }));
    const related = new Set(
        reviews.flatMap((review) => review?.voice?.related.map((row) => `${row.targetId}/${row.index}`) ?? [])
    );
    const owners = Map.groupBy(
        open.flatMap((q, i) =>
            q.decides.map((id) => ({ id, i, material: reviewEvidenceOf(q)?.consequential === true }))
        ),
        (row) => row.id
    );
    const ranges = saved.items
        .filter((item) => item.status !== "rejected")
        .filter((item) => item.kind === "speaker-range");
    assert.equal(observed.lines.length, source.transcript.length);
    const observations = observed.lines.map((row, index) => {
        const original = source.transcript[index]!;
        const label = original.speaker;
        const active = ranges.filter((r) => rangeCovers(r, index, label, row.from));
        const best = strongestRange(active);
        const guard = best?.evidence?.attributionGuard;
        const hearing = hearingAt.get(index);
        const requests = active.flatMap((r) => owners.get(r.id) ?? []);
        const anchor = best && sha256Json([best.id, best.fromSec, best.toSec, best.evidence?.transcriptLine]);
        const line = byIndex.get(index);
        const eligible = speakers.eligibility.get(index);
        const guess = row.disposition === "guess" ? visibleGuess(row.name) : undefined;
        return {
            index,
            from: row.from ?? null,
            to: row.to ?? lines.span(index)?.toSec ?? null,
            band: row.disposition,
            assigned: row.disposition === "supported" ? slot(row.name) : null,
            ...(row.disposition === "guess" && { guessed: slot(guess?.name), guessPercent: guess?.percent }),
            requested: requests.length > 0,
            trace: {
                represented: active.some((r) => related.has(`${r.id}/${index}`)),
                playedByRequest: requests.some(({ i }) => {
                    const span = clips[i]!;
                    return (
                        row.from !== undefined &&
                        row.from !== null &&
                        span.fromSec < (row.to ?? lines.end(index) ?? row.from) &&
                        row.from < span.toSec
                    );
                }),
                ...(hearing
                    ? {
                          hearing: {
                              side: hearing.side,
                              verified: hearing.verified,
                              opposite: hearing.opposite,
                              wholeVoice: hearing.wholeVoice,
                              cleanWindow: Boolean(hearing.cleanWindow),
                              kind: hearing.kind,
                              group: hearing.group,
                              seconds: hearing.seconds,
                              samples: hearing.samples,
                              selectedSamples: hearing.selectedSamples,
                              share: hearing.share,
                          },
                      }
                    : {}),
                review: {
                    asks: [...new Set(requests.map((r) => r.i))],
                    material: requests.some((r) => r.material),
                    conflicting: active.some(
                        (r) => r.evidence?.labelConflict === true || r.evidence?.channelConflict === true
                    ),
                    proposals: active.length,
                    address: anchor,
                },
                candidate: slot(best?.speaker),
                provider: slot(label),
                label: labels.indexOf(label),
                rules: best?.rules.filter((rule) => knownRules.has(rule)) ?? [],
                score: row.score,
                guard: guard === "review-only" || guard === "insufficient-support" ? guard : "none",
                reviewOnly: best?.evidence?.reviewOnly === true,
                side: eligible?.channel.side ?? "unknown",
                strong: eligible?.channel.strong ?? false,
                seat: eligible ? seatSupportsName(eligible, line?.energyMic) : false,
                choices: eligible?.choices.map(slot) ?? [],
                segmentMic: line?.micShare ?? null,
                energyMic: line?.energyMic ?? null,
                rawMic: line?.energyMicRaw ?? null,
                echo: line?.echo ?? null,
                acoustic: line?.echoOfCall ?? null,
                live: slot(line?.liveName),
                shown: line
                    ? Object.keys(line.speaking)
                          .filter((k) => line.speaking[k]! > 0)
                          .map(slot)
                    : [],
                ignored: speakers.assessment.ignored.has(index),
                indicatorUnknown: line?.speakingUnknown ?? true,
            },
        };
    });
    const unresolved = observations.filter((r) => r.band === "unknown" || r.band === "guess" || r.band === "mixed");
    return {
        observations,
        summary: {
            speakerQuestions: open.filter((q) => q.about === "speaker").length,
            restrictedSpeakerQuestions: open.filter((q) => q.about === "speaker" && q.choices.length < 2).length,
            termQuestions: open.filter((q) => q.about === "term" || q.about === "dictionary").length,
            questionSpanSeconds: clips.reduce((n, clip) => n + Math.max(0, clip.toSec - clip.fromSec), 0),
            plannedPlaybackSeconds: clips.reduce(
                (n, clip) =>
                    n +
                    Math.max(
                        0,
                        clip.toSec + (clip.padAfterSec ?? clip.padSec) - Math.max(0, clip.fromSec - clip.padSec)
                    ),
                0
            ),
            suggestedItems: pending.length - open.length,
            suggestedRanges: pending.filter((item) => item.kind === "speaker-range").length,
            reviewOnlyRanges: ranges.filter((r) => r.evidence?.reviewOnly === true).length,
            requestedLines: observations.filter((r) => r.requested).length,
            directClipOverlaps: observations.filter((r) => r.trace.playedByRequest).length,
            scopeQuestions: reviews.filter((review) => review?.voice).length,
            consequential: reviews.filter((review) => review?.consequential).length,
            relatedOnly: unresolved.filter((r) => r.trace.represented && !r.requested).length,
            unaskedDoubts: unresolved.filter((r) => !r.requested).length,
            unaskedWithoutSupport: observations.filter(
                (r) => !r.requested && r.band !== "confirmed" && r.band !== "supported"
            ).length,
            unaskedWithoutName: observations.filter(
                (r) =>
                    !r.requested &&
                    (r.band === "unknown" ||
                        r.band === "mixed" ||
                        (r.band === "source" && r.trace.provider === null) ||
                        (r.band === "guess" && r.guessed == null))
            ).length,
            unmappedSource: observations.filter((r) => r.band === "source" && r.trace.provider === null).length,
            unmappedSupported: observations.filter((r) => r.band === "supported" && r.assigned === null).length,
        },
    };
}
