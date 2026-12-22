import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { SafeJSON } from "@genesiscz/utils/json";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { AcousticShare } from "@genesiscz/utils/meetings/echo";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { seatSpan } from "@genesiscz/utils/meetings/seats";
import { copyVoiceView, readVoiceLibrary, type VoiceLibrarySnapshot } from "@genesiscz/utils/meetings/voice-library";
import { profiler } from "@genesiscz/utils/profile";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { type Presence, sameName } from "@genesiscz/utils/transcribe/speakers";
import type { AttributionMode } from "../engine/evidence/attribution";
import type { GroupName } from "../engine/identity/GroupNaming";
import type { LearningSupport } from "../engine/learning/profile-view";
import type { OpenedMeeting } from "../opened-meeting";
import { seatSupportsName } from "../speaker-eligibility";
import { LineSpeakers } from "../speaker-evidence";
import type { VoiceGroups, VoiceLine } from "../voice-names";
import { ENERGY_CALL_LEANS } from "./seat";
import type { LabelContext, LineLabel, SpeakerLabeler, SpeakerLabelerId } from "./types";
import { SPEAKER_LABELER_IDS } from "./types";

const prof = profiler.scope("meetings-suggest");

// The synchronous rule lets the pure item writer use the same registry without loading a labeler's dependencies.
type LabelerLoader = ((
    opened: OpenedMeeting,
    settings: MeetingsConfig["global"]["speakerLabels"]
) => Promise<SpeakerLabeler>) &
    Pick<SpeakerLabeler, "rule">;
const LABELERS: Record<SpeakerLabelerId, LabelerLoader> = {
    seat: Object.assign(async () => (await import("./seat")).seatLabeler, { rule: MeetingRule.Attendance }),
    voice: Object.assign(
        async (opened: OpenedMeeting, settings: MeetingsConfig["global"]["speakerLabels"]) =>
            (await import("./voice")).voiceLabeler({ opened, settings: settings.voice }),
        { rule: MeetingRule.VoiceEmbedding }
    ),
};

export function speakerLabelRule(id: SpeakerLabelerId): MeetingRule {
    return LABELERS[id].rule;
}

/** A line this much on the microphone, owned by the only person at the room seat, is that person's (speakers.md). */
export const STRANGER_SETTLED_MIC = 0.9;
/** A line of this many words or fewer is a filler: too short for a voice to tell a stranger, not worth a question. */
export const STRANGER_FILLER_WORDS = 3;

/**
 * The lines where the voice's "does not sound like the seat's person" is not asked (I2 of the 2026-11-24 pass): a
 * line at least `STRANGER_SETTLED_MIC` on the microphone that the seat labeler gave to the only person in the room
 * (an echo puts a remote voice on the call channel, not at 90 % on the microphone), and a filler of
 * `STRANGER_FILLER_WORDS` words or fewer. On such a line the seat's own label stands.
 */
export function strangerSettled(options: {
    lines: LabelContext["lines"];
    seats: readonly LineLabel[];
    textOf: (index: number) => string | undefined;
}): (index: number) => boolean {
    const owned = new Set(
        options.seats
            .filter(
                (label) => label.reason === "seat-of-one" && label.person && !label.reviewOnly && label.seat === "mic"
            )
            .map((label) => label.index)
    );
    const onMic = new Set(
        options.lines
            .filter((line) => line.seat === "mic" && (line.energyMic ?? 0) >= STRANGER_SETTLED_MIC)
            .map((line) => line.index)
    );
    return (index) => {
        const words = options.textOf(index)?.trim().split(/\s+/u).filter(Boolean).length;
        return (owned.has(index) && onMic.has(index)) || (words !== undefined && words <= STRANGER_FILLER_WORDS);
    };
}

/**
 * Seat ownership wins; a stranger veto wins over ownership; otherwise a named proposal wins over a refusal. A seat
 * label keeps the voice's support for its own person, so the voice's agreement is not dropped with the voice label.
 */
export function mergeLineLabels(
    byLabeler: ReadonlyMap<SpeakerLabelerId, LineLabel[]>,
    /** The lines where a stranger veto is not asked (`strangerSettled`). */
    settled?: (index: number) => boolean,
    attributionMode?: AttributionMode
): LineLabel[] {
    const byLine = new Map<number, LineLabel[]>();

    for (const labels of byLabeler.values()) {
        for (const label of labels) {
            if (label.reason === "not-the-seat-person" && settled?.(label.index)) {
                continue;
            }

            const group = byLine.get(label.index) ?? [];
            group.push(label);
            byLine.set(label.index, group);
        }
    }

    return [...byLine]
        .sort(([a], [b]) => a - b)
        .map(([, labels]) => {
            const guarded = attributionMode === "guarded";
            // A voice group's guess never overrides a name another labeler gives the line; it may replace a guess.
            const namedElsewhere = labels.some(
                (label) => label.labeler !== "voice" && label.person && !label.reviewOnly
            );
            const matched = labels.find(
                (label) =>
                    label.labeler === "voice" &&
                    label.reason === "named" &&
                    label.person &&
                    (!guarded || !label.reviewOnly) &&
                    ((label.voiceGroup === undefined && !label.turns) || !namedElsewhere)
            );
            if (
                matched &&
                !labels.some(
                    (label) =>
                        label.reason === "seat-of-one" &&
                        label.person &&
                        (!guarded || !label.reviewOnly) &&
                        sameName(label.person, matched.person!)
                )
            ) {
                return matched;
            }
            const veto = labels.find((label) => label.reason === "not-the-seat-person");
            if (veto) {
                return veto;
            }

            const owned = labels.find(
                (label): label is LineLabel & { person: string } => label.reason === "seat-of-one" && !!label.person
            );
            if (!owned) {
                return labels.find((label) => label.person) ?? labels[0]!;
            }

            const support =
                owned.voiceSupport ??
                labels.find((label) => label.voiceSupport && sameName(label.voiceSupport.person, owned.person))
                    ?.voiceSupport;
            return support ? { ...owned, voiceSupport: support } : owned;
        });
}

async function labelContext({
    opened,
    voiceEnabled,
    storedPresence,
    measuredEnergy,
    attributionMode,
}: {
    opened: OpenedMeeting;
    voiceEnabled: boolean;
    storedPresence?: Presence[];
    measuredEnergy?: AcousticShare;
    attributionMode?: AttributionMode;
}) {
    const guarded = attributionMode === "guarded";
    const meeting = await opened.meeting();
    const evidence = await prof.measureAsync("speakers.evidence", () => opened.evidence());
    const energy = measuredEnergy ?? (await prof.measureAsync("speakers.energy", () => opened.energy())).share;
    const record = opened.record;
    const presence = storedPresence ?? (await prof.measureAsync("speakers.presence", () => opened.presence()));
    const attended: LabelContext["attended"][number][] = [];
    const ownMic = record.seats?.microphones?.find((group) => group.id === "self");
    // A room seat says where a person sat; a stay a person or an agent stated (`attendance --add`, source "hand") says
    // when they were there at all, so no line outside it is theirs. A platform roster's stay is the call's, which a
    // person in the room does not follow: it bounds no room seat.
    const statedStays = (name: string) =>
        record.participants
            .filter((person) => sameName(person.name, name))
            .flatMap((person) => (person.stays ?? []).filter((stay) => stay.source === "hand"));
    for (const row of record.seats?.room ?? []) {
        const seat = seatSpan(row);
        const name = seat.name;
        const stays = statedStays(name);
        const spans = stays.length
            ? stays.flatMap((stay) => {
                  const fromSec = Math.max(seat.fromSec ?? 0, stay.fromSec);
                  const toSec = Math.min(seat.toSec ?? Infinity, stay.toSec ?? Infinity);
                  return fromSec < toSec ? [{ fromSec, toSec }] : [];
              })
            : [{ fromSec: seat.fromSec ?? 0, toSec: seat.toSec ?? Infinity }];
        const viaDevice = record.seats?.microphones?.some(
            (group) => group.id !== "self" && group.deviceId && group.people.some((person) => sameName(person, name))
        );
        const atOwnMic = !ownMic || ownMic.people.some((person) => sameName(person, name));
        for (const { fromSec, toSec } of spans) {
            if (viaDevice) {
                attended.push({ person: name, seat: "call", fromSec, toSec });
            }

            if (atOwnMic) {
                attended.push({ person: name, seat: "mic", fromSec, toSec });
            }
        }
    }
    for (const row of record.seats?.remote ?? []) {
        const { name, fromSec = 0, toSec = Infinity } = row;
        // A mapped input may transmit this occupant outside their personal call stay.
        // speakersFor intersects the appropriate account and the physical occupancy for each line.
        if (fromSec < toSec && !record.participants.some((p) => sameName(p.name, name) && p.stays?.length === 0)) {
            attended.push({ person: name, seat: "call", fromSec, toSec });
        }
    }
    // Only participants with no explicit seat inherit the old self/call fallback. Never fill a saved gap.
    for (const stay of presence ?? []) {
        if (
            record.seats?.room.some((row) => sameName(seatSpan(row).name, stay.name)) ||
            record.seats?.remote.some((row) => sameName(row.name, stay.name))
        ) {
            continue;
        }
        const self = record.participants.some((person) => person.self && sameName(person.name, stay.name));
        attended.push({
            person: stay.name,
            seat: record.seats ? (self ? "mic" : "call") : undefined,
            fromSec: stay.fromSec,
            toSec: stay.toSec,
        });
    }
    const measured = lineEvidence(
        meeting.transcript,
        evidence ?? { segments: [], speaking: [] },
        presence,
        voiceEnabled || guarded ? energy : energy && ((from, to) => energy(from, to) ?? energy.raw?.(from, to))
    );
    const speakers = new LineSpeakers({
        devices: opened.roomDevices,
        merges: opened.peopleMerges,
        lines: measured,
        record,
        meeting,
        presence,
        selfName: record.participants.find((p) => p.self)?.name ?? evidence?.selfName,
    });
    const context: LabelContext = {
        attributionMode,
        lines: prof.measure("speakers.line-evidence", () =>
            measured.flatMap((line): LabelContext["lines"][number][] => {
                const { index, startSec: fromSec, endSec: toSec } = line;
                const energyMic = line.energyMic ?? line.energyMicRaw;
                const share = energyMic ?? line.micShare;
                const eligibility = speakers.eligibility.get(index)!;
                // A missing channel or an exact tie establishes neither seat.
                if (share === undefined || share === ENERGY_CALL_LEANS) {
                    return [];
                }

                return [
                    {
                        index,
                        fromSec,
                        toSec,
                        seat: share > ENERGY_CALL_LEANS ? "mic" : "call",
                        energyMic,
                        ...(eligibility.channel.side === "mixed"
                            ? { eligible: [], guessEligible: eligibility.choices }
                            : { eligible: eligibility.choices }),
                        rosterOnly: guarded
                            ? !seatSupportsName(eligibility, line.energyMic)
                            : eligibility.channel.side === "call" &&
                              eligibility.choices.length === 1 &&
                              (!record.seats?.remote.some((row) => sameName(row.name, eligibility.choices[0]!)) ||
                                  eligibility.excluded.some((row) => row.reason.includes("muted"))),
                    },
                ];
            })
        ),
        attended: attended.filter((row) => !speakers.isRoomDevice(row.person)),
        neverShownSpeaking: speakers.neverShownSpeaking(attended.map((row) => row.person)),
        personName: (name) => speakers.personName(name),
        project: record.project,
    };
    const settledFor = (seats: readonly LineLabel[]) =>
        strangerSettled({ lines: context.lines, seats, textOf: (index) => meeting.transcript[index]?.text });
    async function forVoice(seats: LineLabel[], applyAbove: number): Promise<LabelContext> {
        if (!context.project || !context.attended.some((stay) => stay.seat)) {
            return context;
        }
        const { meetingVoiceSeeds } = await import("./voice-seeds");
        const seeds = meetingVoiceSeeds({
            opened,
            meeting,
            evidence,
            energy,
            presence,
            context,
            seats,
            applyAbove,
            speakers,
            measured,
        });
        const seatOwners = new Map<number, string>();
        for (const label of seats) {
            if (label.reason === "seat-of-one" && label.person && !label.reviewOnly) {
                seatOwners.set(label.index, label.person);
            }
        }

        return { ...context, ...seeds, seatOwners, applyAbove };
    }
    return { context, forVoice, settledFor };
}

export async function proposeSpeakerLabels(
    opened: OpenedMeeting,
    settings: MeetingsConfig["global"]["speakerLabels"],
    storedPresence?: Presence[],
    options: {
        voiceOnly?: boolean;
        applyAbove?: number;
        energyMicShare?: AcousticShare;
        warnings?: string[];
        attributionMode?: AttributionMode;
        assignmentMode?: AttributionMode;
    } = {}
): Promise<LineLabel[]> {
    const enabled = SPEAKER_LABELER_IDS.filter((id) => settings[id].enabled);
    if (!enabled.length) {
        return [];
    }
    const { context, forVoice, settledFor } = await labelContext({
        opened,
        voiceEnabled: settings.voice.enabled,
        storedPresence,
        measuredEnergy: options.energyMicShare,
        attributionMode: options.attributionMode,
    });
    const applyAbove = options.applyAbove ?? (await opened.config()).global.suggest.applyAbove;
    const byLabeler = new Map<SpeakerLabelerId, LineLabel[]>();

    for (const id of enabled) {
        using _labeler = prof.section(`speakers.labeler.${id}`);
        const inputs =
            id === "voice" ? await forVoice(byLabeler.get("seat") ?? [], applyAbove) : { ...context, applyAbove };
        byLabeler.set(id, await (await LABELERS[id](opened, settings)).propose(inputs));
    }

    options.warnings?.push(...fewSampleWarnings(byLabeler.get("voice") ?? [], settings.voice.minSamples));

    const settled = settledFor(byLabeler.get("seat") ?? []);

    return options.voiceOnly
        ? (byLabeler.get("voice") ?? []).filter(
              (label) => !(label.reason === "not-the-seat-person" && settled(label.index))
          )
        : mergeLineLabels(byLabeler, settled, options.assignmentMode ?? options.attributionMode);
}

/** One sentence per person the voice left out of a split for too few samples, with the count of lines that wait. */
export function fewSampleWarnings(labels: readonly LineLabel[], minSamples: number): string[] {
    const waiting = new Map<string, number>();

    for (const label of labels) {
        if (label.reason === "few-samples" && label.next) {
            waiting.set(label.next.person, (waiting.get(label.next.person) ?? 0) + 1);
        }
    }

    return [...waiting].map(
        ([person, lines]) =>
            `${person} has fewer than ${minSamples} voice samples at a seat shared with others, so the voice left them out of the choice on ${lines} lines; those lines wait for more samples (speakerLabels.voice.minSamples).`
    );
}

// Keep one meeting's embeddings while its editor is open. Track, clock, source identity or span changes invalidate it.
let lastEmbeddings: { key: string; lines: VoiceLine[] } | undefined;

async function previewVoiceLines(options: {
    opened: OpenedMeeting;
    context: LabelContext;
    model: string;
    signal?: AbortSignal;
}) {
    const { opened, context, model, signal } = options;
    const { voiceReadMeeting } = await import("../voices");
    const sound = await (await voiceReadMeeting(opened)).sound();
    const identities = new Map<string, ReturnType<typeof fileIdentity>>();
    const slices = context.lines.map((line) => {
        const slice = sound.slice({ ...line, purpose: "voice" });
        if (slice && !identities.has(slice.path)) {
            identities.set(slice.path, fileIdentity(slice.path));
        }
        return [line, slice];
    });
    const key = SafeJSON.stringify([opened.record.id, model, [...identities], slices]);
    let lines = lastEmbeddings?.key === key ? lastEmbeddings.lines : undefined;
    if (!lines) {
        const { embedSeatLines } = await import("./voice");
        // The empty path explicitly disables both persistent caches, including the default inferred from audio.
        lines = await embedSeatLines({
            lines: context.lines,
            sound,
            config: await opened.config(),
            cachePath: "",
            signal,
        });
        signal?.throwIfAborted();
        if (lines.every((line) => line.channels.every((channel) => channel.quality === "ready"))) {
            lastEmbeddings = { key, lines };
        }
    }
    return lines;
}

export async function preparePreviewLabels(options: {
    opened: OpenedMeeting;
    settings: MeetingsConfig["global"]["speakerLabels"];
    presence?: Presence[];
    signal?: AbortSignal;
    measuredEnergy?: AcousticShare;
    attributionMode?: AttributionMode;
    assignmentMode?: AttributionMode;
    readVoiceLines?: (context: LabelContext, model: string) => Promise<VoiceLine[]>;
    /** Both sides of one threshold preview score against the same voice library snapshot. */
    voiceLibrary?: () => VoiceLibrarySnapshot;
    learningSupport?: LearningSupport;
    /** Group naming: the grouping's voice groups (each line's group and each group's vector). */
    groups?: VoiceGroups;
    /** Group naming: the second library tier, whose prints may support a guess only. */
    guessLibrary?: () => VoiceLibrarySnapshot;
    /** Group naming: receives the sound's name of every voice group. */
    onGroupNames?: (names: readonly GroupName[]) => void;
}) {
    const { opened, settings, presence, signal, measuredEnergy } = options;
    type VoiceSettings = typeof settings.voice;
    if (!settings.seat.enabled && !settings.voice.enabled) {
        return (_voice: VoiceSettings, _applyAbove: number): LineLabel[] => [];
    }
    const { context, forVoice, settledFor } = await labelContext({
        opened,
        voiceEnabled: settings.voice.enabled,
        storedPresence: presence,
        measuredEnergy,
        attributionMode: options.attributionMode,
    });
    const seat = settings.seat.enabled ? await LABELERS.seat(opened, settings) : undefined;
    const seatsAt = (applyAbove: number) => seat?.propose({ ...context, applyAbove }) ?? [];
    if (!settings.voice.enabled || !context.project || !context.attended.some((stay) => stay.seat)) {
        return (_voice: VoiceSettings, applyAbove: number) => seatsAt(applyAbove);
    }
    const { voiceLabeler } = await import("./voice");
    if (options.learningSupport && !options.voiceLibrary) {
        throw new Error("Trial voice support requires its own frozen library.");
    }
    const supplied = options.voiceLibrary?.();
    const voiceLibrary = supplied ? (options.learningSupport ? copyVoiceView(supplied) : supplied) : readVoiceLibrary();
    const capturedAt = new Date().toISOString();
    const learningSupport = options.learningSupport
        ? (await import("../engine/learning/profile-view")).checkedTrialSupport({
              view: voiceLibrary,
              support: options.learningSupport,
              meeting: opened.record.id,
              project: context.project,
              scope: settings.voice.sampleScope,
          })
        : options.voiceLibrary
          ? null
          : undefined;
    let embeddings: { model: string; lines: Promise<VoiceLine[]> } | undefined;
    const previewLines = (inputs: LabelContext, model: string) => {
        if (embeddings?.model !== model) {
            embeddings = { model, lines: previewVoiceLines({ opened, context: inputs, model, signal }) };
        }
        return embeddings.lines;
    };
    return async (voice: VoiceSettings, applyAbove: number) => {
        if (learningSupport && voice.sampleScope !== learningSupport.scope) {
            throw new Error("Trial voice support is for a different scope.");
        }
        const seats = await seatsAt(applyAbove);
        const inputs = await forVoice(seats, applyAbove);
        const voices = await voiceLabeler({
            opened,
            settings: voice,
            readLines: options.readVoiceLines ?? previewLines,
            learningSupport,
            capturedAt,
            voiceLibrary,
            groups: options.groups,
            guessLibrary: options.guessLibrary?.(),
            onGroupNames: options.onGroupNames,
        }).propose(inputs);
        return mergeLineLabels(
            new Map([
                ["seat", seats],
                ["voice", voices],
            ]),
            settledFor(seats),
            options.assignmentMode ?? options.attributionMode
        );
    };
}
