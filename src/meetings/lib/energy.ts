import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type AcousticShare, type EchoCache, echoForRange, readEchoCache } from "@genesiscz/utils/meetings/echo";
import {
    type ChannelCalibration,
    type ChannelCalibrationOptions,
    type ChannelEnergy,
    calibrateChannels,
    micShare,
    readCachedChannelEnergy,
    type SilentCallSpan,
    silentCallSpans,
} from "@genesiscz/utils/meetings/energy";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { alignSegments } from "@genesiscz/utils/meetings/segment-clock";
import type { EvidenceSpan, MeetingEvidence, SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { voiceEvidenceSchema } from "@genesiscz/utils/meetings/voice";
import { placeBeforeReconnects } from "@genesiscz/utils/transcribe/line-places";

const { log } = logger.scoped("meetings-energy");

/** A channel reverses dominance after echo removal. Neither measurement alone settles identity. */
export function echoChangesSide({ energyMicRaw, energyMic }: { energyMicRaw?: number; energyMic?: number }): boolean {
    return energyMicRaw !== undefined && energyMic !== undefined && (energyMicRaw - 0.5) * (energyMic - 0.5) < 0;
}

export interface MicEnergy {
    /** The microphone channel's energy share per time range; undefined when the layout is unknown. */
    share?: AcousticShare;
    calibration?: ChannelCalibration;
}

/**
 * The microphone's share where the call's own sound is lost: it leans to the microphone and proves nothing. Under
 * `ENERGY_MIC_LEANS`, so the name of the seat stays a guess that a voice can correct.
 */
const UNPROVEN_MIC_SHARE = 0.6;

/** `share`, with nothing certain about the microphone in the spans where the call was recorded and is lost. */
export function withLostCall(share: AcousticShare, lost: readonly EvidenceSpan[]): AcousticShare {
    const inLost = (fromSec: number, toSec: number) =>
        lost.some((span) => span.fromSec < toSec && span.toSec > fromSec);
    const capped = (read: NonNullable<AcousticShare["raw"]>) => (fromSec: number, toSec: number) => {
        const value = read(fromSec, toSec);
        return value !== undefined && inLost(fromSec, toSec) ? Math.min(value, UNPROVEN_MIC_SHARE) : value;
    };
    return Object.assign(capped(share), {
        acoustic: share.acoustic,
        voice: share.voice,
        ...(share.raw ? { raw: capped(share.raw) } : {}),
    });
}

function savedEnergy(store: MeetingStore, record: MeetingRecord, audioPath: string): ChannelEnergy | undefined {
    return readCachedChannelEnergy(join(store.folder(record.id), "evidence", "energy.bin"), audioPath);
}

/**
 * The evidence with its segments on the clock of the sound. The same object when the recording has no saved energy or
 * its clock is right. `lines` is the source's final text: it places the segments just before a new connection.
 */
export function alignedEvidence(
    store: MeetingStore,
    record: MeetingRecord,
    evidence: MeetingEvidence,
    options: ChannelCalibrationOptions = {},
    { measured, lines = [] }: { measured?: ChannelEnergy; lines?: SourceMeeting["transcript"] } = {}
): MeetingEvidence {
    const energy = measured ?? (evidence.audioPath ? savedEnergy(store, record, evidence.audioPath) : undefined);
    if (!energy) {
        return evidence;
    }

    const { layout } = calibrateChannels(energy, evidence.segments, options);
    const aligned = alignSegments(evidence.segments, energy, layout);
    const { segments, shifts: reconnects } = placeBeforeReconnects(evidence.segments, aligned.segments, lines);
    const shifts = [
        ...aligned.shifts,
        ...reconnects.map((shift) => ({
            ...shift,
            channel: shift.channel === "mic" ? ("mic" as const) : ("call" as const),
        })),
    ].sort((a, b) => a.fromSec - b.fromSec);
    if (!shifts.length) {
        return evidence;
    }

    log.debug({ meeting: record.id, shifts }, "the recorder's segments left the clock of the sound; moved back");
    return { ...evidence, segments: [...segments], segmentShifts: shifts };
}

/**
 * The meeting's audio energy (cached in its record folder as `evidence/energy.bin`), with the channel layout
 * calibrated on the recorder's tagged segments. Reads only: storing the calibration is `storeCalibration`. Nothing
 * when the source keeps no audio or ffmpeg is missing.
 */
export async function energyMicShareFor(
    store: MeetingStore,
    record: MeetingRecord,
    evidence: MeetingEvidence | null,
    options: ChannelCalibrationOptions = {},
    measured?: ChannelEnergy
): Promise<MicEnergy> {
    if (!evidence?.audioPath) {
        return {};
    }

    const energy = measured ?? savedEnergy(store, record, evidence.audioPath);

    if (!energy) {
        return {};
    }

    const calibration = calibrateChannels(energy, evidence.segments, options);
    log.debug({ meeting: record.id, ...calibration }, "channel layout calibrated");
    const { layout } = calibration;
    const echo = await readEchoCache({
        audioPath: evidence.audioPath,
        cachePath: join(store.folder(record.id), "evidence", "echo.json"),
        layout,
    });
    const folder = join(store.folder(record.id), "evidence");
    const voicesPath = join(folder, "voice-scores.json"),
        enrolmentPath = join(folder, "voices.json");
    const voices = existsSync(voicesPath)
        ? voiceEvidenceSchema.safeParse(SafeJSON.parse(readFileSync(voicesPath, "utf8")))
        : undefined;
    const stat = statSync(evidence.audioPath);
    const validVoices =
        voices?.success &&
        voices.data.source === SafeJSON.stringify([evidence.audioPath, stat.size, stat.mtimeMs]) &&
        existsSync(enrolmentPath) &&
        voices.data.enrolment === Bun.hash(readFileSync(enrolmentPath)).toString()
            ? voices.data.lines
            : undefined;
    const share: AcousticShare = Object.assign(
        (fromSec: number, toSec: number) => (echo ? echoForRange(echo, fromSec, toSec)?.cleanMicShare : undefined),
        {
            acoustic: (fromSec: number, toSec: number) => (echo ? echoForRange(echo, fromSec, toSec) : undefined),
            voice: (fromSec: number, toSec: number) => validVoices?.[`${fromSec}:${toSec}`],
        }
    );
    share.raw = (fromSec, toSec) => micShare(energy, layout, fromSec, toSec);
    return {
        calibration,
        ...(layout === "unknown"
            ? {}
            : { share: evidence.callLost?.length ? withLostCall(share, evidence.callLost) : share }),
    };
}

/**
 * Keep the same physical measurements and voice matches in preview and persisted runs. The echo's share stands before
 * the energy's, so the lost stretches of the call (`lost`) cap it here too.
 */
export function previewShare(
    energy: MicEnergy | undefined,
    echo: EchoCache | undefined,
    lost: readonly EvidenceSpan[] = []
): AcousticShare | undefined {
    const share = echo
        ? Object.assign(
              (fromSec: number, toSec: number) =>
                  echoForRange(echo, fromSec, toSec)?.cleanMicShare ?? energy?.share?.(fromSec, toSec),
              {
                  acoustic: (fromSec: number, toSec: number) => echoForRange(echo, fromSec, toSec),
                  raw: energy?.share?.raw ?? energy?.share,
                  // The echo wrapper keeps the cached voice matches, or no line of a calibrated meeting has a voice.
                  voice: energy?.share?.voice,
              }
          )
        : energy?.share;
    return share && echo && lost.length ? withLostCall(share, lost) : share;
}

/** The stretches where the call's channel stayed silent, over the transcript; none without a calibrated share. */
export function callSilentSpans(energy: MicEnergy, endSec: number): SilentCallSpan[] {
    return energy.share && endSec > 0 ? silentCallSpans(energy.share, 0, endSec) : [];
}

/** Stores the calibration and the silent call stretches as `evidence.channels` when they changed. */
export async function storeCalibration(options: {
    store: MeetingStore;
    record: MeetingRecord;
    calibration: ChannelCalibration;
    callSilent: SilentCallSpan[];
}): Promise<MeetingRecord> {
    const { store, record } = options;
    const channels = { ...options.calibration, callSilent: options.callSilent };

    if (SafeJSON.stringify(record.evidence?.channels) === SafeJSON.stringify(channels)) {
        return record;
    }

    log.debug({ meeting: record.id, layout: channels.layout, silent: channels.callSilent.length }, "channels stored");
    return store.update(
        record.id,
        {
            command: "calibrate",
            change: `channels ${channels.layout}, ${channels.callSilent.length} silent call stretches`,
        },
        (current) => {
            current.evidence = { ...current.evidence, channels };
        }
    );
}
