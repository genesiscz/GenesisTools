import { openProject } from "@app/recorder/lib/edit";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { clipOfMovie } from "./clip";
import { onClip } from "./clip-line";
import { type MusicFile, scanEditMusic } from "./edit-music";
import { type Box, type Fact, type FactsFile, readSavedFacts, saveFacts, startOf } from "./facts";
import { MATTE_SENSOR, makeMatte } from "./matte";
import { movieHoles } from "./movie-holes";
import { hasOtherSeconds, MovieChangedError, movieMark } from "./movie-mark";
import { type NativeScan, type NativeSensor, runNativeScan } from "./native-scan";
import { noteScenes } from "./scenes/choose";
import { SCENE_SENSOR, scenesAgain } from "./scenes/find-scenes";
import { withWholeHeads } from "./scenes/whole-heads";
import { canRun, SENSORS, type Sensor } from "./sensors";
import { changeStreamerMemory, readStreamerMemory, type StreamerMemory } from "./streamer-memory";
import { withClicksOf } from "./tracked";
import { hasMusic, hasVoice, makeVoice, VOICE_SENSOR } from "./voice";
import { isRefused, newWebcam } from "./webcam";

export interface ScanInput {
    movie: string;
    /** Run every sensor again, also the ones whose facts are there. */
    again?: boolean;
    /** Also write the person as a grey movie beside the clip, for the effects that put something behind them. */
    matte?: boolean;
    /** Where other clips of this recording show the webcam; absent takes the window saved for the streamer. */
    webcamBox?: Box | null;
    /** Percent of the time the scan may work; it rests between two frames for the other part. */
    maxLoad?: number;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
}

export interface ScanResult {
    facts: FactsFile;
    /** The sensors that ran now. */
    ran: string[];
    /** The sensors that lack what they read (no transcript, no chat). */
    skipped: Array<Pick<Sensor, "id" | "needs">>;
    native: NativeScan["stats"] | null;
    /** The sensors that gave up in this run; the next scan tries them again. */
    failed: NativeScan["failed"];
    /** What the run that cut the person out did; null when none ran or nobody fills a part of the picture. */
    matte: NativeScan["stats"]["matte"] | null;
    /** The music under the edit with its beats; null when the edit has none. */
    music: MusicFile | null;
    /** The window this clip shows, when a person has not said yet whether it is the webcam. */
    newWebcamBox: Box | null;
    streamer: StreamerMemory | null;
}

/** Runs the sensors that have not seen this movie yet and merges what they find into its facts file. */
export async function scanMovie(input: ScanInput): Promise<ScanResult> {
    const { movie, signal } = input;
    const clip = clipOfMovie(movie) ?? null;
    const streamer = clip?.streamer ? readStreamerMemory(clip.streamer) : null;
    const lent = input.webcamBox && !isRefused(input.webcamBox, streamer) ? input.webcamBox : null;
    const webcamBox = lent ?? streamer?.webcamBox ?? null;
    const before = readSavedFacts(movie);
    const known = input.again ? undefined : before;
    const mark = movieMark(movie);
    await movieHoles(movie, signal);
    const possible = SENSORS.filter((sensor) => canRun(sensor, { movie, clip }));
    const stamps = new Map(possible.map((sensor) => [sensor.id, sensor.stamp?.({ movie, clip })]));
    const due = possible.filter(
        (sensor) =>
            !known?.sensors.some(
                (done) =>
                    done.id === sensor.id && done.version === sensor.version && done.input === stamps.get(sensor.id)
            )
    );
    const durationSec =
        known?.durationSec ?? (await probeVideo({ input: movie, hdr: "allow", signal })).durationUs / 1_000_000;
    const asked = due.flatMap((sensor): NativeSensor[] => (sensor.native ? [sensor.native] : []));
    let scan: Promise<NativeScan> | undefined;
    const native = () => {
        scan ??= runNativeScan({
            movie,
            sensors: asked,
            webcamBox: null,
            maxLoad: input.maxLoad ?? 100,
            onProgress: input.onProgress,
            signal,
        });
        return scan;
    };
    const found: Fact[] = [];
    const gaveUp: NativeScan["failed"] = [];

    for (const sensor of due) {
        try {
            const maxLoad = input.maxLoad ?? 100;
            const seen = await sensor.run({ movie, durationSec, clip, streamer, maxLoad, native, signal });
            found.push(...seen);
        } catch (error) {
            signal?.throwIfAborted();

            if (!sensor.mayFail) {
                throw error;
            }

            logger.warn({ error, sensor: sensor.id }, "[clips] the scan goes on without a sensor");
            gaveUp.push({ sensor: sensor.id, error: error instanceof Error ? error.message : String(error) });
        }
    }

    const failed = [...(scan ? (await scan).failed : []), ...gaveUp];
    const ran = due.filter(
        (sensor) => !failed.some((item) => item.sensor === sensor.native || item.sensor === sensor.id)
    );
    const replaced = new Set(ran.flatMap((sensor) => sensor.kinds));
    // The matte and the voice are runs of their own and a tracked thing is a person's click, so a new scan keeps them.
    const matte =
        before?.facts.filter((fact) => fact.kind === "matte" || fact.kind === "voice" || fact.kind === "tracked") ?? [];
    const merged: FactsFile = {
        version: 1,
        movie,
        durationSec,
        sensors: [
            ...(
                known?.sensors ??
                before?.sensors.filter((done) => done.id === MATTE_SENSOR.id || done.id === VOICE_SENSOR.id) ??
                []
            ).filter((done) => !due.some((sensor) => sensor.id === done.id)),
            ...ran.map(({ id, version }) => {
                const input = stamps.get(id);
                return input ? { id, version, input } : { id, version };
            }),
        ],
        facts: [...(known?.facts ?? matte).filter((fact) => !replaced.has(fact.kind)), ...found].sort(
            (a, b) => startOf(a) - startOf(b)
        ),
    };
    const isLooked = merged.sensors.some(
        (done) => done.id === SCENE_SENSOR.id && done.version === SCENE_SENSOR.version
    );
    const looks = !isLooked || ran.some((sensor) => sensor.id === "head");
    const windows = [
        ...(webcamBox ? [webcamBox] : []),
        ...(streamer?.scenes ?? []).flatMap(({ camera }) => camera ?? []),
    ];
    /** A clip that got longer while it was looked at keeps what moved with it: these times are of the old movie. */
    const sameSeconds = async () => {
        if (await hasOtherSeconds(movie, { mark, durationSec }, signal)) {
            throw new MovieChangedError(
                "This clip got longer while it was looked at, so what was found is not kept. Look at it again."
            );
        }
    };
    // A click on a thing can come in while a scan of a minute runs, and it stays.
    const save = (next: FactsFile) =>
        onClip(movie, async () => {
            await sameSeconds();
            return saveFacts(withClicksOf(readSavedFacts(movie), next));
        });
    /** A file that the scan made for this movie takes its place, unless the movie is another one now. */
    const keep = async (file: { place: () => void; drop: () => void } | null) => {
        try {
            if (file) {
                await onClip(movie, async () => {
                    await sameSeconds();
                    file.place();
                });
            }
        } finally {
            file?.drop();
        }
    };
    const scanned = await save(
        looks ? await scenesAgain(merged, { known: windows, refused: streamer?.notWebcam, signal }) : merged
    );

    if (streamer && !before?.sensors.some((done) => done.id === SCENE_SENSOR.id)) {
        noteScenes(streamer.slug, scanned);
    }

    const made = input.matte
        ? await makeMatte(scanned, { maxLoad: input.maxLoad ?? 100, onProgress: input.onProgress, signal })
        : null;
    await keep(made);
    const cut = await save(await withWholeHeads(made?.facts ?? scanned, signal));
    const load = { maxLoad: input.maxLoad ?? 100, signal };
    const voiced =
        hasMusic(cut) && (input.again || !hasVoice(cut))
            ? await extra("the voice without the music", () => makeVoice(cut, load), signal)
            : null;
    await keep(voiced);
    const facts = voiced ? await save(voiced.facts) : cut;
    const { project } = await openProject(movie);
    const music = await extra("the beats of the edit's music", () => scanEditMusic(movie, project, load), signal);
    return {
        facts,
        ran: [
            ...ran.map((sensor) => sensor.id),
            ...(looks ? [SCENE_SENSOR.id] : []),
            ...(made ? [MATTE_SENSOR.id] : []),
            ...(voiced ? [VOICE_SENSOR.id] : []),
        ],
        music,
        matte: made?.native?.matte ?? null,
        skipped: SENSORS.filter((sensor) => !possible.includes(sensor)).map(({ id, needs }) => ({ id, needs })),
        native: scan ? (await scan).stats : null,
        failed,
        newWebcamBox: (streamer && newWebcam(facts, streamer)?.box) ?? null,
        streamer,
    };
}

/** A part of the scan that only one effect needs. The facts are saved, so an app too old for it loses that part alone. */
async function extra<T>(what: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T | null> {
    try {
        return await work();
    } catch (error) {
        signal?.throwIfAborted();
        const build = toolCommand("macos", "permissions", "build", "--add-part", "clips");
        logger.warn(
            { error },
            `The scan goes on without ${what}. An older GenesisTools.app does not know it: ${build}`
        );
        return null;
    }
}

/** Remembers where this streamer's webcam stands, so later clips look there first. */
export function keepWebcamBox(streamer: StreamerMemory, box: Box): StreamerMemory {
    return changeStreamerMemory(streamer.slug, () => ({ webcamBox: box }));
}
