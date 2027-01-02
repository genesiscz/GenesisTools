import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { downloadVodPart } from "@app/video/clips/vod";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { type Candidate, type CandidatesFile, changeCandidates, readCandidates, relearnMoments } from "./candidates";
import { type CaptionTranscript, cutCaptions, spokenWords } from "./captions";
import { type Clip, changeClip, knownClip, movieGone, saveClip } from "./clip";
import { decideClip, decisionOf } from "./clip-decision";
import { ensureWords, type WordsResult } from "./clip-words";
import type { Actor } from "./decision";
import { decisionOfLevel, levelAfterDecision, type MomentLevelName, personLevel, UNRATED } from "./moment-level";
import { clipDir, clipsDir, transcriptPathFor } from "./paths";
import { onClipClock, saveTold } from "./reader/told";
import { uploadCaptions } from "./reader/upload-captions";
import { vodSourceOf } from "./sites";
import { snapRange } from "./snap-range";
import { streamTitle } from "./stream-title";
import { downloadCaptions, downloadYoutubeSection } from "./youtube";

export interface LocatedCandidate {
    file: CandidatesFile;
    candidate: Candidate;
}

/**
 * A candidate id is its recording's folder and its start second; a range cut by hand ends in `-range-<from>-<to>`.
 */
export function locateCandidate(id: string): LocatedCandidate {
    const hand = id.replace(/-range-\d+-\d+$/u, "");
    const key = hand === id ? id.slice(0, id.lastIndexOf("-")) : hand;
    const file = key ? readCandidates(key) : undefined;
    const candidate = file?.candidates.find((entry) => entry.id === id);

    if (!file || !candidate) {
        throw new Error(`No candidate ${id}; \`${toolCommand("clips find")} <recording url>\` lists them`);
    }

    return { file, candidate };
}

export function setCandidateState(ids: readonly string[], state: Candidate["state"]): Candidate[] {
    // Every id is checked first, so a typo leaves all the candidates as they were.
    const found = ids.map((id) => locateCandidate(id));
    const changed = found.map(({ file, candidate }) => {
        const { candidates } = changeCandidates(file.vod.id, (now = file) => ({
            ...now,
            candidates: now.candidates.map((entry) =>
                entry.id === candidate.id ? { ...entry, state, level: levelAfterDecision(entry.level, state) } : entry
            ),
        }));
        return candidates.find((entry) => entry.id === candidate.id) ?? { ...candidate, state };
    });
    relearnMoments();
    return changed;
}

/** A person says how good a moment is, or takes that back with null. The decision follows the level. */
export function setMomentLevel(id: string, level: MomentLevelName | null): Candidate {
    const { file, candidate } = locateCandidate(id);
    const state = decisionOfLevel(level);
    const said = level === null ? UNRATED : personLevel(level);
    const { candidates } = changeCandidates(file.vod.id, (now = file) => ({
        ...now,
        candidates: now.candidates.map((entry) => (entry.id === id ? { ...entry, state, level: said } : entry)),
    }));
    relearnMoments();
    return candidates.find((entry) => entry.id === id) ?? { ...candidate, state, level: said };
}

export function clipIdFrom(name: string): string {
    const id = name
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    return id || "clip";
}

/** A clip that can be worked on. Null also when its movie is gone. */
export function savedClip(id: string): Clip | null {
    const clip = knownClip(id);
    return clip && !movieGone(clip) ? clip : null;
}

export interface CutResult {
    clip: Clip;
    words: WordsResult;
}

export async function cutCandidate({
    id,
    range,
    exact,
    quality,
    transcribe,
    interactive,
    by,
    signal,
}: {
    id: string;
    /** Other ends than the candidate's own, for a cut between two sentences. */
    range?: { fromSec: number; toSec: number };
    /** Keep the candidate's own seconds; without it and without `range` the ends move to a sentence or a pause. */
    exact?: boolean;
    /** The video quality ("480p", "720p60"); absent takes the best. */
    quality?: string;
    transcribe: boolean;
    /** False never asks for a transcription; absent asks in a terminal. */
    interactive?: boolean;
    /** Who wants this clip. A clip that the app cuts by itself is not kept by anybody. */
    by: Actor;
    signal?: AbortSignal;
}): Promise<CutResult> {
    const located = locateCandidate(id);
    const { file } = located;
    const candidate = { ...located.candidate, ...range };
    const { vod } = file;
    const source = vodSourceOf(vod.url);
    const clipId = clipIdFrom(candidate.id);
    const dir = clipDir(clipId);
    let clip = savedClip(clipId);
    let captions: CaptionTranscript | null = null;
    let language: string | null = clip?.language ?? null;
    mkdirSync(dir, { recursive: true });
    const found =
        source.site === "youtube"
            ? await downloadCaptions({ url: vod.url, dir: clipsDir("vods", vod.id), signal })
            : null;

    if (!clip && !range && !exact) {
        const snapped = await snapRange({
            url: vod.url,
            source,
            fromSec: candidate.fromSec,
            toSec: candidate.toSec,
            durationSec: vod.durationSec,
            words: found ? spokenWords(found.lines, candidate) : null,
            signal,
        });
        candidate.fromSec = snapped.fromSec;
        candidate.toSec = snapped.toSec;
    }

    if (found) {
        language = found.language || language;
        // A clip that exists holds its own seconds, and the words have to stand on the same ones.
        const { fromSec, toSec } = clip?.source ?? candidate;
        captions = cutCaptions({ lines: found.lines, fromSec, toSec, language });
    }

    if (!clip) {
        out.log.info(
            `Loading ${formatTimecode(candidate.fromSec)}-${formatTimecode(candidate.toSec)} of the recording`
        );
        let movie: string;
        let toSec = candidate.toSec;
        let startedAt: string | null = null;

        if (source.site === "youtube") {
            movie = join(dir, "movie.mp4");
            const maxHeight = quality ? Number.parseInt(quality, 10) || undefined : undefined;
            const { fromSec } = candidate;
            await downloadYoutubeSection({ url: vod.url, fromSec, toSec, output: movie, maxHeight, signal });
        } else {
            const provider = CLIP_PROVIDERS[source.site];
            const recording = await provider.fetchVod(source.id, signal);
            const playback = await provider.vodPlayback({ vod: recording, quality, signal });
            startedAt = playback.startAt ?? recording.startedAt;
            toSec = Math.min(toSec, playback.durationSec);
            const part = await downloadVodPart({
                vod: recording,
                playback,
                fromSec: candidate.fromSec,
                toSec,
                outDir: dir,
                force: false,
                fetchPlaylist: provider.fetchPlaylist,
                jobs: 4,
                signal,
            });
            // The facts and the edit are named after the movie, and a better quality later takes its place.
            movie = quality ? join(dir, "movie.mp4") : part.output;

            if (movie !== part.output) {
                renameSync(part.output, movie);
            }
        }

        const facts = await readMediaFacts({ input: movie, signal });
        clip = saveClip({
            version: 1,
            id: clipId,
            title: streamTitle(vod.title),
            streamer: vod.streamer,
            language,
            movie,
            durationSec: facts.durationSec || toSec - candidate.fromSec,
            source: { site: vod.site, url: vod.url, fromSec: candidate.fromSec, toSec, startedAt, chat: vod.chat },
            candidateId: candidate.id,
            createdAt: new Date().toISOString(),
            origin: { kind: "moment", momentId: candidate.id },
            why: candidate.why,
        });

        if (candidate.told) {
            saveTold(clip.movie, onClipClock(candidate.told, clip.source));
        }
    }

    if (by.kind !== "app") {
        setCandidateState([candidate.id], "kept");
        clip = decisionOf(clip) ? clip : decideClip(clip.id, "kept", by);
    }

    if (!captions && source.site !== "youtube" && !existsSync(transcriptPathFor(clip.movie))) {
        captions = await uploadCaptions({ vodId: vod.id, movie: clip.movie, ...clip.source, signal });
        const spoken = captions?.language ?? null;
        clip = spoken && !clip.language ? changeClip(clip.id, () => ({ language: spoken })) : clip;
    }

    const words = await ensureWords({
        movie: clip.movie,
        durationSec: clip.durationSec,
        language: clip.language,
        captions,
        transcribe,
        interactive,
    });
    return { clip, words };
}
