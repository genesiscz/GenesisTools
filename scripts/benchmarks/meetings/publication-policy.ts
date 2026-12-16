import { sha256Json } from "@genesiscz/utils/hash";
import { out } from "@genesiscz/utils/logger";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import {
    isPersonActor,
    type MeetingItem,
    meetingItemSchema,
    meetingRecordSchema,
} from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { MeetingEvidence, SourceMeeting } from "@genesiscz/utils/meetings/sources";
import type { VoicePrint, VoiceStore } from "@genesiscz/utils/meetings/voice-store";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { transcriptMarkdown } from "../../../src/meetings/lib/export";
import { lineSpeakerFacts } from "../../../src/meetings/lib/look";
import { speakerRows } from "../../../src/meetings/lib/polish/rows";
import { seatSupportsName } from "../../../src/meetings/lib/speaker-eligibility";
import { LineSpeakers } from "../../../src/meetings/lib/speaker-evidence";
import { seatLabeler } from "../../../src/meetings/lib/speaker-labels/seat";
import { needsSpeakerReview } from "../../../src/meetings/lib/speaker-scores";
import { applySuggestionChanges, planSuggestions } from "../../../src/meetings/lib/suggest";
import { correctTranscript } from "../../../src/meetings/lib/transcript-corrections";
import { nameByVoice, type VoiceLine } from "../../../src/meetings/lib/voice-names";

const start = "2026-02-02T10:00:00Z";
const owner = "Alex Elm";
const remote = ["Avery Pike", "Bea Pine", "Casey Reed"];
const config = meetingsConfigSchema.parse({});
const readers = ["transcript", "look", "polish", "export"] as const;
type Reader = (typeof readers)[number];
type Display = { kind: "plain" | "caveated"; name: string } | { kind: "unknown" };
type Authority = "direct" | "supported" | "provisional" | "unresolved";
interface Projection {
    display: Record<Reader, Display>;
    ranking: number | null;
    reuse: "disabled";
    confirmation: "pending" | "captured";
}

// Case-specific truth stays outside both policies. The strict arm changes only the display threshold.
const fixtures = [
    { id: "clean-seat", family: "calibrated-seat", activity: 0.9, energy: 0.9, threshold: 0.8, expected: owner },
    { id: "strict-seat", family: "calibrated-seat", activity: 0.9, energy: 0.9, threshold: 1, expected: owner },
    { id: "missing-energy", family: "uncalibrated-seat", activity: 0.51, threshold: 0, expected: null },
    { id: "sparse-indicator", family: "platform-coverage", activity: 0, threshold: 0, expected: null },
    { id: "review-only", family: "review-restriction", activity: 0.51, threshold: 0, expected: null },
    { id: "direct", family: "human-answer", activity: 0, threshold: 1, expected: owner },
] as const;
type Fixture = (typeof fixtures)[number];
type Range = Extract<MeetingItem, { kind: "speaker-range" }>;

const utterance = (startSec: number): TranscriptEntry => ({
    speaker: "Speaker 1",
    startSec,
    endSec: startSec + 5,
    text: "The next draft is ready.",
});

function sparseVoice(speakers: LineSpeakers) {
    const print: VoicePrint = {
        meeting: "fixture-enrollment",
        sourceSha: "fixture-digest",
        seat: "call",
        track: "source-call",
        fromSec: 0,
        toSec: 5,
        embedding: [1, 0, 0],
        confirmedAt: start,
    };
    const store: VoiceStore = {
        version: 1,
        model: "fixture-model",
        people: {
            [remote[0]!]: { samples: [print] },
            [remote[1]!]: { samples: [{ ...print, embedding: [0, 1, 0] }] },
        },
    };
    const line: VoiceLine = {
        index: 1,
        seat: "call",
        track: "source-call",
        eligible: speakers.eligibility.get(1)?.choices,
        channels: [
            {
                quality: "ready",
                model: store.model,
                embedding: [0.5, 0, Math.sqrt(0.75)],
                fromSec: 15,
                toSec: 20,
                channel: 0,
                track: "isolated-call",
                source: { audioPath: "fixture.wav", size: 1, mtimeMs: 1 },
            },
        ],
    };
    const compare = (attributionMode: "legacy" | "guarded") =>
        nameByVoice({
            ...config.global.speakerLabels.voice,
            minSamples: 1,
            attributionMode,
            neverShownSpeaking: speakers.neverShownSpeaking(remote),
            lines: [line],
            store,
            attended: remote.map((person) => ({ person, seat: "call", fromSec: 0, toSec: 20 })),
        })[0]!;
    const guarded = compare("guarded");
    return { label: guarded, signal: { legacy: compare("legacy").reason, guarded: guarded.reason } };
}

async function capture(fixture: Fixture) {
    const sparse = fixture.id === "sparse-indicator";
    const direct = fixture.id === "direct";
    const target = sparse ? 1 : 0;
    const transcript = sparse ? [utterance(0), utterance(15)] : [utterance(0)];
    const record = meetingRecordSchema.parse({
        id: "2026-02-02_10-00-planning",
        title: "Planning",
        start,
        createdAt: start,
        createdBy: "new",
        seats: { room: [owner], remote: sparse ? remote.map((name) => ({ name })) : [] },
        participants: [{ name: owner, self: true }, ...(sparse ? remote.map((name) => ({ name })) : [])],
        items:
            fixture.id === "review-only" || direct
                ? [
                      meetingItemSchema.parse({
                          id: "i1",
                          kind: "speaker-range",
                          status: direct ? "confirmed" : "suggested",
                          label: transcript[target]!.speaker,
                          speaker: owner,
                          fromSec: 0,
                          toSec: 0,
                          confidence: 0.95,
                          suggestedAt: start,
                          rules: [direct ? MeetingRule.User : MeetingRule.Attendance],
                          evidence: { transcriptLine: target, reviewOnly: !direct, endSec: 5 },
                          ...(direct
                              ? {
                                    decision: {
                                        token: "fixture-answer",
                                        actor: { kind: "listen" },
                                        previous: { status: "suggested" },
                                        entry: { action: "confirm" },
                                    },
                                }
                              : {}),
                      }),
                  ]
                : [],
    });
    const meeting: SourceMeeting = {
        sourceMeetingId: `fixture-${fixture.id}`,
        title: record.title,
        start,
        participants: record.participants,
        speakers: [],
        folders: [],
        transcript,
    };
    const end = sparse ? 20 : 5;
    const split = end * fixture.activity;
    const evidence: MeetingEvidence = {
        files: [],
        segments: [
            ...(split > 0 ? [{ startSec: 0, endSec: split, channel: "mic" as const }] : []),
            { startSec: split, endSec: end, channel: "system" },
        ],
        speaking: sparse ? [{ tSec: 0, speaking: remote.slice(0, 2) }] : [],
        selfName: owner,
    };
    const energyMicShare = () => ("energy" in fixture ? fixture.energy : undefined);
    const measuredLines = lineEvidence(transcript, evidence, undefined, energyMicShare);
    const speakers = new LineSpeakers({ record, meeting, lines: measuredLines, selfName: owner });
    const eligibility = speakers.eligibility.get(target)!;
    const energy = measuredLines[target]!.energyMic;
    const seat = seatSupportsName(eligibility, energy);
    const voice = sparse ? sparseVoice(speakers) : undefined;
    const labels = voice
        ? [voice.label]
        : fixture.id === "review-only" || direct
          ? []
          : await seatLabeler.propose({
                lines: [
                    {
                        index: target,
                        fromSec: 0,
                        toSec: 5,
                        seat: "mic",
                        energyMic: energy,
                        eligible: eligibility.choices,
                        rosterOnly: !seat,
                    },
                ],
                attended: [{ person: owner, seat: "mic", fromSec: 0, toSec: 5 }],
                project: undefined,
                attributionMode: "guarded",
            });
    const source = sha256Json({ meeting, evidence, measuredLines, before: record });
    const changes = planSuggestions({
        record,
        meeting,
        attributionMode: "guarded",
        applyAbove: fixture.threshold,
        rules: ["speakers"],
        dictionary: { abbrExpansion: "every", entries: [] },
        sourceWords: [],
        now: start,
        evidence,
        labels,
        measuredLines,
        // Keep this experiment focused on publication. Questions cannot turn a rule score into an answer.
        questionBudget: 0,
    });
    applySuggestionChanges(record, changes);
    return { record, transcript, target, seat, signal: voice?.signal, source };
}

const unknown: Display = { kind: "unknown" };
const plain = (name: string | null | undefined): Display => (name ? { kind: "plain", name } : unknown);
const through = (claim: Display): Record<Reader, Display> => ({
    transcript: claim,
    look: claim,
    polish: claim,
    export: claim,
});

function transcriptClaim(entry: TranscriptEntry): Display {
    if (entry.band === "guess") {
        return { kind: "caveated", name: entry.speaker };
    }

    if (entry.questioned && entry.band !== "confirmed") {
        return entry.suggestedSpeaker ? { kind: "caveated", name: entry.suggestedSpeaker } : unknown;
    }

    return entry.band === "applied" || entry.band === "confirmed" ? plain(entry.speaker) : unknown;
}

function authorityOf(range: Range | undefined, seat: boolean): Authority {
    if (!range?.speaker) {
        return "unresolved";
    }

    if (
        range.status === "confirmed" &&
        isPersonActor(range.decision?.actor?.kind) &&
        range.decision?.entry?.action === "confirm"
    ) {
        return "direct";
    }

    return range.status === "suggested" &&
        seat &&
        range.rules.includes(MeetingRule.Attendance) &&
        !needsSpeakerReview(range)
        ? "supported"
        : "provisional";
}

async function runCase(fixture: Fixture) {
    const { record, transcript, target, seat, signal, source } = await capture(fixture);
    const entry = transcript[target]!;
    const facts = lineSpeakerFacts(record, { fromSec: entry.startSec!, toSec: entry.endSec! })({
        index: target,
        label: entry.speaker,
        startSec: entry.startSec!,
    });
    const range = facts.confirmed ?? facts.suggested ?? facts.covering.find((item) => item.speaker);
    const authority = authorityOf(range, seat);
    const options = { record, transcript, config, withSuggested: true, applyAbove: fixture.threshold };
    const corrected = correctTranscript({ ...options, format: "json" }).entries[target]!;
    const exported = transcriptMarkdown({ ...options, frontmatter: false, timestamps: false, playLinks: false });
    const polish = speakerRows(record, transcript, { confirmed: "heard" })[target]!;
    const shared = {
        ranking: range?.confidence ?? null,
        confirmation: authority === "direct" ? "captured" : "pending",
        reuse: "disabled",
    } as const;
    const guarded: Projection = {
        ...shared,
        display: {
            transcript: transcriptClaim(corrected),
            look: plain(facts.confirmed?.speaker ?? facts.suggested?.speaker),
            polish: plain(polish.name),
            export: transcriptClaim(exported.applied.entries[target]!),
        },
    };
    const name = range?.speaker;
    const claim: Display =
        authority === "supported" || authority === "direct" ? plain(name) : name ? { kind: "caveated", name } : unknown;
    const x5: Projection = { ...shared, display: through(claim) };
    return {
        id: fixture.id,
        family: fixture.family,
        source,
        target,
        authority,
        applyAbove: fixture.threshold,
        guarded,
        x5,
        ...(signal ? { signal } : {}),
    };
}

type Case = Awaited<ReturnType<typeof runCase>>;

function score(cases: readonly Case[], project: (row: Case) => Projection) {
    const blank = () => ({
        targets: 0,
        falsePlainNames: 0,
        omissions: 0,
        unresolvedTargets: 0,
        unresolvedOwnerRisk: 0,
        caveatedNames: 0,
    });
    const totals = blank();
    const byFamily: Record<string, ReturnType<typeof blank>> = {};
    let readerDisagreements = 0;
    let refusedPromotions = 0;
    for (const row of cases) {
        const fixture = fixtures.find(({ id }) => id === row.id)!;
        const projection = project(row);
        const views = readers.map((reader) => projection.display[reader]);
        const plainNames = views.flatMap((observed) => (observed.kind === "plain" ? [observed.name] : []));
        const owners = new Set(plainNames);
        byFamily[row.family] ??= blank();
        const family = byFamily[row.family];
        const omission =
            fixture.expected !== null && views.some((v) => v.kind !== "plain" || v.name !== fixture.expected);
        for (const counts of [totals, family]) {
            counts.targets++;
            counts.falsePlainNames += plainNames.filter((name) => name !== fixture.expected).length;
            counts.omissions += Number(omission);
            counts.unresolvedTargets += Number(fixture.expected === null);
            counts.unresolvedOwnerRisk += Number(fixture.expected === null && views.some((v) => v.kind !== "unknown"));
            counts.caveatedNames += views.filter((v) => v.kind === "caveated").length;
        }
        readerDisagreements += Number(owners.size > 1 || (plainNames.length > 0 && plainNames.length < readers.length));
        refusedPromotions += Number(projection.confirmation === "captured" && row.authority !== "direct");
    }
    return { ...totals, readerDisagreements, refusedPromotions, byFamily };
}

/** Advisory fixture comparison. Both arms read the same in-memory E4 decisions. */
export async function publicationPolicyExperiment() {
    const cases = await Promise.all(fixtures.map(runCase));
    const guarded = score(cases, (row) => row.guarded);
    const x5 = score(cases, (row) => row.x5);
    const wrongReader = score(cases, (row) =>
        row.id === "clean-seat" ? { ...row.x5, display: { ...row.x5.display, polish: plain("Wrong Example") } } : row.x5
    );
    const silent = score(cases, (row) => ({ ...row.x5, display: through(unknown) }));
    const promoted = score(cases, (row) =>
        row.id === "review-only" ? { ...row.x5, confirmation: "captured" } : row.x5
    );
    return {
        scope: "synthetic advisory comparison",
        budget: { sourceTargets: fixtures.length, readersPerTarget: readers.length, arms: 2, providerCalls: 0 },
        cases,
        guarded,
        x5,
        controls: { wrongReader, silent, promoted },
    };
}

if (import.meta.main) {
    if (Bun.argv.length !== 2) {
        throw new Error("The publication comparison accepts only its built-in fixture cases.");
    }

    out.result(await publicationPolicyExperiment());
}
