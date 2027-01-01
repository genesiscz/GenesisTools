import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { THIS_MAC } from "@genesiscz/utils/ai/media/make";
import { sayVoiceOf } from "@genesiscz/utils/ai/voices/say-voice";
import { typedVoiceProblem } from "@genesiscz/utils/ai/voices/typed-voice";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { changeJsonFile, readJsonFile, writeJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import { chosenMakers, draftOf } from "../who";
import { SCIENCE } from "./science";
import { type Series, type StudioVideo, seriesSchema, studioVideoSchema } from "./types";
import { voiceNameFor } from "./voice-model";

const SHIPPED: readonly Series[] = [SCIENCE];

export const studioDir = (videoId: string, ...parts: string[]) => join(clipsDir("studio", videoId), ...parts);
const videoPath = (videoId: string) => studioDir(videoId, "video.json");
const seriesPath = (seriesId: string) => join(clipsDir("series", seriesId), "series.json");

function foldersIn(root: string): string[] {
    return existsSync(root)
        ? readdirSync(root, { withFileTypes: true }).flatMap((item) => (item.isDirectory() ? [item.name] : []))
        : [];
}

export function readSeries(id: string): Series {
    const series = readJsonFile(seriesPath(id), seriesSchema) ?? SHIPPED.find((item) => item.id === id);

    if (!series) {
        throw new Error(
            `No series ${id}. There are: ${listSeries()
                .map((item) => item.id)
                .join(", ")}`
        );
    }

    return series;
}

export function listSeries(): Series[] {
    const own = foldersIn(clipsDir("series")).filter((id) => existsSync(seriesPath(id)));
    return [...new Set([...own, ...SHIPPED.map((item) => item.id)])].map(readSeries);
}

export const saveSeries = (series: Series): Series => writeJsonFile(seriesPath(series.id), seriesSchema, series);

export function readVideo(id: string): StudioVideo {
    const video = readJsonFile(videoPath(id), studioVideoSchema);

    if (!video) {
        throw new Error(`No video ${id}. List them with: ${toolCommand("clips studio list")}`);
    }

    return video;
}

/** The folders of the videos, also of one whose script does not open. */
export const videoIds = (): string[] => foldersIn(clipsDir("studio"));

/** The videos by their names. */
export function listVideos(): StudioVideo[] {
    return videoIds()
        .flatMap((id) => {
            try {
                return existsSync(videoPath(id)) ? [readVideo(id)] : [];
            } catch (error) {
                logger.warn({ error, id }, "[clips] a video of the Studio does not open");
                return [];
            }
        })
        .sort((a, b) => a.id.localeCompare(b.id));
}

/** Somebody else saved the script since it was read. */
export class StaleRevision extends Error {
    constructor(
        readonly asked: number,
        readonly current: number
    ) {
        super(
            `The script is at revision ${current} now and you read ${asked}. Read it again and make the change on that one.`
        );
        this.name = "StaleRevision";
    }
}

/**
 * The one way to change a video. With a revision it is refused when somebody else has saved since; without one the
 * change must be right on any revision, as adding a source is.
 */
export async function changeVideo(
    id: string,
    { revision, change }: { revision?: number; change(video: StudioVideo): StudioVideo }
): Promise<StudioVideo> {
    // The lock names its process, so one that was killed in the middle keeps nobody waiting.
    return changeJsonFile(videoPath(id), studioVideoSchema, (saved) => {
        const video = saved ?? readVideo(id);

        if (revision !== undefined && revision !== video.revision) {
            throw new StaleRevision(revision, video.revision);
        }

        return { ...change(video), id, revision: video.revision + 1 };
    });
}

export const slugOf = (text: string) =>
    text
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, 48)
        .replace(/^-+|-+$/g, "") || "video";

export interface NewVideo {
    series: string;
    question: string;
    id?: string;
    /** Another language than the one of the series, with a voice of this Mac that speaks it. */
    language?: string;
    voice?: string;
}

/** A part that the series gives to nobody goes to the one whom the person chose under "Who does what". */
function withMakers(series: Series): Series {
    const { pictures, motion } = chosenMakers();
    const { makers } = series;
    return {
        ...series,
        makers: {
            ...makers,
            picture: makers.picture ?? pictures,
            motion: makers.motion ?? motion,
            motionDraft: makers.motionDraft ?? draftOf(makers.motion ?? motion),
        },
    };
}

/** Who speaks a series in this language. A named voice wins; else the usual voice of the language. */
export async function speakerOf(series: Series, spoken: string, voice?: string): Promise<Series["voice"]> {
    const usual = spoken === series.language ? series.voice.name : voiceNameFor(series.voice, spoken);
    const own = voice ? sayVoiceOf(voice) : null;
    const isOfThisMac = series.voice.provider === "macos";
    // A named voice of this Mac may speak any language; the voices of a model all speak the same ones.
    const name = usual || isOfThisMac ? (voice ?? usual) : undefined;
    const speaker = own
        ? { accountId: own.account ?? THIS_MAC, provider: own.provider, model: own.model, name: own.voice }
        : name && { ...series.voice, name };

    if (!speaker) {
        throw new Error(
            isOfThisMac
                ? `The series has no voice for ${spoken}. Name one with --voice`
                : `The voice of this series does not speak ${spoken}. Take another series or another language`
        );
    }

    const problem = voice && !own ? await typedVoiceProblem({ provider: series.voice.provider, name: voice }) : null;

    if (problem) {
        throw new Error(problem);
    }

    return speaker;
}

export async function newVideo({
    series: seriesId,
    question,
    id = slugOf(question),
    language,
    voice,
}: NewVideo): Promise<StudioVideo> {
    const series = readSeries(seriesId);
    const spoken = language ?? series.language;
    const speaker = await speakerOf(series, spoken, voice);

    return changeJsonFile(videoPath(id), studioVideoSchema, (saved) => {
        if (saved) {
            throw new Error(`There is a video ${id} already. Give the new one another name with --id`);
        }

        return {
            version: 1 as const,
            id,
            revision: 1,
            question,
            series: { ...withMakers(series), language: spoken, voice: speaker },
            sources: [],
            facts: [],
            found: [],
            scenes: [],
            music: null,
            built: null,
            building: null,
        };
    });
}

const textPath = (videoId: string, sha: string) => studioDir(videoId, "sources", `${sha}.txt`);

/** The words of a source as they were when the program loaded it; empty when the file is gone, so no quote stands in it. */
export function sourceText(videoId: string, sha: string): string {
    const path = textPath(videoId, sha);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function keepSourceText(videoId: string, sha: string, text: string): void {
    if (!existsSync(textPath(videoId, sha))) {
        atomicWriteFileSync(textPath(videoId, sha), text);
    }
}
