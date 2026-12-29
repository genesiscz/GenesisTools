import { statSync } from "node:fs";
import type { Clip } from "../clip";
import type { FactOf } from "../facts";
import { gameSignals } from "../games";
import { SIGNALS } from "../signals";
import { type FrameNumbers, findHomes, PictureTrack } from "../signals/picture-track";
import { measureSignals } from "../signals/registry";
import { type TrackPiece, Tracks } from "../signals/tracks";
import type { ClipSignal, SignalSpan } from "../signals/types";
import { vodKey, vodSourceOf } from "../sites";
import { measureWithApp, type NativeMeasure } from "./native-measure";
import { readSignals } from "./results";
import { framesOf, measureDir, readPlaces, trackPieces } from "./store";

const CLOSE = { fps: 15, facesPerSec: 5 };
/** A clip that is compared with itself says less: a clip of one long shout has no usual voice. */
const ALONE = 0.75;

interface Around {
    vodId: string;
    /** The folder of the numbers of the recording that the clip was cut from. */
    dir: string;
    fromSec: number;
    toSec: number;
}

function recordingOf(clip: Clip | null): Around | null {
    const { site, url, fromSec, toSec } = clip?.source ?? {};

    if (!url || fromSec === undefined || toSec === undefined || (site !== "twitch" && site !== "kick")) {
        return null;
    }

    try {
        const vodId = vodKey(vodSourceOf(url));
        return { vodId, dir: measureDir(vodId), fromSec, toSec };
    } catch {
        // The address of a viewer's clip names no recording, and then there is nothing to compare with.
        return null;
    }
}

const covers = (pieces: readonly TrackPiece[], { fromSec, toSec }: Around) =>
    pieces.some((piece) => piece.fromSec <= fromSec && piece.toSec >= fromSec) &&
    pieces.some((piece) => piece.fromSec <= toSec && piece.toSec >= toSec);

/** Changes when the recording was measured again, so that a clip that was cut before it is read again. */
export function signalStamp(clip: Clip | null): string | undefined {
    const around = recordingOf(clip);
    const stat = around ? statSync(around.dir, { throwIfNoEntry: false }) : undefined;
    return stat ? String(Math.round(stat.mtimeMs)) : undefined;
}

const round = (value: number) => Math.round(value * 1000) / 1000;

/** The part of a moment that lies in the clip, in seconds of the clip. */
function inClip(span: SignalSpan, startSec: number, durationSec: number): SignalSpan | null {
    const fromSec = Math.max(0, span.fromSec - startSec);
    const toSec = Math.min(durationSec, span.toSec - startSec);
    const peakSec = Math.min(toSec, Math.max(fromSec, span.peakSec - startSec));
    return toSec > fromSec ? { ...span, fromSec: round(fromSec), toSec: round(toSec), peakSec: round(peakSec) } : null;
}

/**
 * The signals of one clip. Its own frames are all looked at. What is usual comes from the whole recording when that was
 * measured, else from the clip itself, and then every moment is less sure.
 */
export async function clipSignals(
    {
        movie,
        clip,
        durationSec,
        maxLoad,
        signal,
    }: {
        movie: string;
        clip: Clip | null;
        durationSec: number;
        maxLoad: number;
        signal?: AbortSignal;
    },
    {
        native = measureWithApp,
        // A clip names no category, so every game is asked: the words on the screen show which it is.
        signals = [...SIGNALS, ...gameSignals(null)],
    }: { native?: NativeMeasure; signals?: readonly ClipSignal[] } = {}
): Promise<FactOf<"signal">[]> {
    const zones = [...new Map(signals.flatMap((item) => item.zones).map((zone) => [zone.id, zone])).values()].filter(
        (zone) => zone.reads === "text"
    );
    const around = recordingOf(clip);
    const pieces = around ? trackPieces(around.dir) : [];
    const recording = around && covers(pieces, around) ? around : null;
    const startSec = recording?.fromSec ?? 0;
    const sparse = recording ? framesOf(recording.dir, "look") : [];
    const places = recording ? readPlaces(recording.dir) : null;
    const { tracks, frames } = await native({
        movie,
        ...(recording ? {} : { listen: { sounds: [] } }),
        watch: {
            measures: ["face", "hand", "stir", ...(zones.length > 0 ? (["zones"] as const) : [])],
            windows: places?.homes.map((home) => home.window) ?? [],
            zones,
            ...CLOSE,
        },
        maxLoad,
        signal,
    });
    const own = frames.map((frame): FrameNumbers => ({ ...frame, atSec: frame.atSec + startSec }));
    const homes = places && places.homes.length > 0 ? places.homes : findHomes({ frames: own, seenSec: durationSec });
    const lengthSec = recording ? Math.max(recording.toSec, ...pieces.map((piece) => piece.toSec)) : durationSec;
    const saved = recording ? readSignals(recording.vodId)?.signals : undefined;
    const measured = measureSignals(
        signals,
        {
            durationSec: lengthSec,
            tracks: new Tracks(lengthSec, recording ? pieces : [{ fromSec: 0, toSec: durationSec, tracks }]),
            picture:
                own.length > 0
                    ? new PictureTrack({ frames: own, sparse: sparse.length > 0 ? sparse : own, homes })
                    : null,
            words: null,
            chat: null,
            viewers: null,
        },
        (id) => saved?.find((item) => item.id === id && item.missing === null)?.spans ?? null
    );
    // One that was found to name the wrong thing would give an effect a wrong reason.
    const trusted = measured.filter(({ signal: { offBecause } }) => offBecause === null);
    return trusted.flatMap(({ signal: { id }, spans }) =>
        spans.flatMap((span) => {
            const part = inClip(span, startSec, durationSec);
            return part
                ? [{ kind: "signal" as const, id, ...part, sure: round(recording ? part.sure : part.sure * ALONE) }]
                : [];
        })
    );
}
