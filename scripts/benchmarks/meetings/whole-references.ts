// Trusted side only. Never import reference files into an isolated predictor.
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeRecursive } from "@genesiscz/utils/fs/remove";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { participantNamer, sameParticipant } from "@genesiscz/utils/meetings/participant-names";
import { nameKey } from "@genesiscz/utils/meetings/people";
import { type MeetingItem, type MeetingRecord, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { journalEntrySchema } from "../../../src/meetings/lib/decision-actions";
import { authorityAt, type DecisionClaim } from "../../../src/meetings/lib/engine/learning/authority";
import { questionClip } from "../../../src/meetings/lib/listen-clips";
import { reviewEvidenceOf } from "../../../src/meetings/lib/questions";
import { readSourceCopy } from "../../../src/meetings/lib/source-copy";
import { sourceRefOf } from "../../../src/meetings/lib/sources";
import { readJson } from "./regression-inputs";
import { stageCase } from "./whole-meeting";
import { rangeCovers } from "./whole-observations";

/** Explain an account rendered as a display name separately from the raw score.
 * Neither evidence nor an answer can choose between two possible aliases. */
export function rosterLinks(roster: readonly string[]) {
    const people = roster.map((name) => ({ name, from: [] }));
    const resolve = participantNamer(people);
    const partners = people.map((p) =>
        people.flatMap((other, i) =>
            p.name.includes("@") !== other.name.includes("@") && sameParticipant(p, other) ? [i] : []
        )
    );
    return people.flatMap(({ name }, account) => {
        const [display, rival] = partners[account]!;
        return name.includes("@") &&
            display !== undefined &&
            rival === undefined &&
            partners[display]?.length === 1 &&
            resolve(name) === roster[display]
            ? [{ account, display }]
            : [];
    });
}

type Reference = { index: number; from: number; to: number; answer: number };
type Grade = "listen" | "window" | "grouped";
type SpeakerRange = Extract<MeetingItem, { kind: "speaker-range" }>;

/** Only an answer with a single target on one line has listening authority. Matching
 * a time alone cannot identify one of two simultaneous lines. Other grades are diagnostic.
 */
export function referenceRows({
    claims,
    roster,
    transcript,
    original,
}: {
    original?: MeetingRecord;
    claims: readonly DecisionClaim[];
    roster: readonly string[];
    transcript: TranscriptEntry[];
}) {
    const lines = new TranscriptLines(transcript);
    const listen = meetingsConfigSchema.parse({}).global.playback.listen;
    const names = roster.map(nameKey);
    const references = new Map<number, Reference & { grade: Grade }>();
    const excluded = new Set<number>();
    const byId = new Map(claims.map((claim) => [claim.item, claim]));
    let unmapped = 0;
    const rank = { listen: 3, window: 2, grouped: 1 };
    /** A clip that also plays another passage does not show which voice the answer was about. */
    function hearsAnother(clip: { fromSec: number; toSec: number }, target: number) {
        return transcript.some((entry, index) => {
            const from = entry.startSec;
            const to = entry.endSec ?? lines.span(index)?.toSec;
            return index !== target && from !== undefined && to !== undefined && from < clip.toSec && to > clip.fromSec;
        });
    }
    function addresses(target: SpeakerRange) {
        return transcript.flatMap((entry, index) =>
            rangeCovers(target, index, entry.speaker, entry.startSec) ? [index] : []
        );
    }
    function add(index: number, name: string, grade: Grade) {
        const from = transcript[index]?.startSec;
        const to = transcript[index]?.endSec ?? lines.span(index)?.toSec;
        if (from === undefined || to === undefined || to <= from) {
            return;
        }
        const key = nameKey(name);
        const answer = names.indexOf(key);
        if (answer === -1 || answer !== names.lastIndexOf(key)) {
            unmapped++;
            excluded.add(index);
            return;
        }
        const previous = references.get(index);
        if (previous && previous.answer !== answer) {
            excluded.add(index);
        }
        if (!previous || rank[previous.grade] < rank[grade]) {
            references.set(index, { index, from, to, answer, grade });
        }
    }
    for (const claim of claims) {
        if (claim.origin !== "direct" || (claim.actor.kind !== "listen" && claim.actor.kind !== "window")) {
            continue;
        }
        const item = claim.target;
        if (item.kind === "speaker-range") {
            const rows = addresses(item);
            for (const index of rows) {
                if (claim.disposition === "confirmed" && item.speaker && !item.voices && !item.segments) {
                    // Confirming a range in a surface does not prove a clip was played.
                    add(index, item.speaker, rows.length === 1 ? "window" : "grouped");
                } else if (claim.disposition === "disputed" || item.voices || item.segments) {
                    excluded.add(index);
                }
            }
        }
        if (item.kind !== "question" || item.about !== "speaker") {
            continue;
        }
        // A selected excerpt can be shorter than the stored range. Padding is context,
        // never evidence that the listener adjudicated the rest of the line.
        const playback = original
            ? questionClip({
                  record: original,
                  question: item,
                  transcript: lines,
                  listen,
                  pads: { beforeSec: 0, afterSec: 0 },
              })
            : reviewEvidenceOf(item)?.representative;
        for (const targetId of item.decides) {
            const sibling = byId.get(targetId);
            if (
                !sibling ||
                sibling.token !== claim.token ||
                sibling.meeting !== claim.meeting ||
                sibling.target.kind !== "speaker-range" ||
                sibling.origin !== "derived"
            ) {
                continue;
            }
            const target = sibling.target;
            const rows = addresses(target);
            if (
                claim.disposition !== "confirmed" ||
                sibling.disposition !== "confirmed" ||
                !item.answer ||
                !target.speaker ||
                target.voices ||
                target.segments ||
                nameKey(item.answer) !== nameKey(target.speaker)
            ) {
                for (const index of rows) {
                    excluded.add(index);
                }
                continue;
            }
            for (const index of rows) {
                const start = transcript[index]?.startSec;
                const end = transcript[index]?.endSec ?? lines.span(index)?.toSec;
                const exact =
                    item.decides.length === 1 &&
                    rows.length === 1 &&
                    start === item.fromSec &&
                    end !== undefined &&
                    (item.toSec === start || item.toSec === end) &&
                    (!item.clip || (item.clip.fromSec <= start && item.clip.toSec >= end)) &&
                    (!item.clip || !hearsAnother(item.clip, index)) &&
                    (!playback ||
                        (playback.fromSec <= start && playback.toSec >= end && !hearsAnother(playback, index)));
                add(index, item.answer, exact ? (claim.actor.kind === "listen" ? "listen" : "window") : "grouped");
            }
        }
    }
    const result: Record<Grade, Reference[]> = { listen: [], window: [], grouped: [] };
    for (const { grade, ...answer } of references.values()) {
        if (!excluded.has(answer.index)) {
            result[grade].push(answer);
        }
    }
    return { ...result, excluded: excluded.size, unmapped };
}

/** Compute the exact blind input digest by the same staging procedure as the predictor.
 * The pinned journal and original record are read only here and never copied to that child.
 */
export function historicalReferences({
    folder,
    journalFile,
    history,
}: {
    folder: string;
    journalFile: string;
    history?: string;
}) {
    const stat = lstatSync(journalFile);
    assert.ok(
        stat.isFile() && stat.nlink === 1 && realpathSync(journalFile) === journalFile,
        "Use an unlinked journal copy"
    );
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "meeting-references-")));
    try {
        // The input digest covers the staged history, so a history trial needs the same file here.
        const input = stageCase(folder, scratch, history);
        const original = meetingRecordSchema.parse(readJson(join(folder, "meeting.json")));
        const prepared = meetingRecordSchema.parse(readJson(join(scratch, "case", "meeting.json")));
        const ref = sourceRefOf(original);
        const source = ref && readSourceCopy(join(scratch, "case"), "meeting", ref);
        assert.ok(source && source.sha256 === sha256Json(source.value), "Missing transcript");
        const journal = readFileSync(journalFile, "utf8")
            .split("\n")
            .filter((line) => line.trim())
            .map((line) => journalEntrySchema.parse(SafeJSON.parse(line, { strict: true })))
            .reverse();
        assert.ok(
            journal.every((row) => row.meeting === original.id) &&
                new Set(journal.map((row) => row.token)).size === journal.length,
            "Ambiguous or foreign journal"
        );
        const asOf = new Date(Math.max(0, ...journal.map((row) => Date.parse(row.at)))).toISOString();
        const claims = authorityAt({
            journal,
            asOf,
            liveItems: new Map([[original.id, new Map(original.items.map((item) => [item.id, item]))]]),
        });
        const grades = referenceRows({
            original,
            claims,
            roster: prepared.participants.map((p) => p.name),
            transcript: source.value.transcript,
        });
        return {
            input,
            journalDigest: sha256Json(journal),
            ...grades,
            aliases: rosterLinks(prepared.participants.map((p) => p.name)),
        };
    } finally {
        removeRecursive(scratch);
    }
}
