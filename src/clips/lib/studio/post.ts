import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import { voicesHeardIn } from "@genesiscz/utils/ai/media/voice-prints";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { shellWord } from "@genesiscz/utils/shell/quote";
import type { Clip } from "../clip";
import { type Extras, extrasIn, extrasOf, isAccepted } from "./extras";
import { contentOf, type MadeFile, madeFile } from "./made-files";
import {
    dutyLines,
    madeByAiOf,
    missingLines,
    type PostFault,
    postFaults,
    sourceLines,
    voiceFaults,
    voiceLines,
    voiceReason,
    voicesOf,
} from "./post-rules";
import { listVideos } from "./store";
import type { StudioVideo, UsedVoice } from "./types";

/** What the Studio knows about the post of one of its clips. */
export interface StudioPost {
    /** Lines for the text of the post. X charges more for a post with a link, so there the sources stay out. */
    lines: string[];
    faults(caption: string): PostFault[];
    /** The label with what a person added to it. */
    label(own?: { made: boolean; reason?: string }): { made: boolean; reason: string | null };
}

/** What a person says yes to when another program changed a movie of the Studio: exactly these bytes. */
export const copyOf = (movie: string): Extras | null => extrasOf([{ what: "a changed copy", sha: contentOf(movie) }]);

/** What the file itself says about the post. The last build can be another movie than the one that goes out. */
function fileFault(video: StudioVideo, file: MadeFile | null, movie: string): PostFault[] {
    const fault = (message: string): PostFault[] => [{ status: "missing", message }];

    if (!file) {
        return isAccepted(video, copyOf(movie))
            ? []
            : fault(
                  `This file is a changed copy of the video "${video.question}", so nobody knows what it says now. Export the video again, or watch the copy and say yes to it in a terminal: ${toolCommand("clips studio check")} ${video.id} --ask --movie ${shellWord(movie)}`
              );
    }

    if (file.build !== video.built?.key) {
        return fault("This file was exported from an older build of the video. Export it again.");
    }

    const extras = extrasIn(video, file);
    return extras && !isAccepted(video, extras)
        ? fault(
              `Nobody has said yes to what is in the movie beside its sentences: ${extras.parts.join(", ")}. Watch it in the Studio and say yes there.`
          )
        : [];
}

const SCOPE = /^clips\/studio\/([^/]+)\//;
const plainVoice = ({ provider, model, name, learned }: UsedVoice): UsedVoice => ({
    provider,
    model,
    name,
    ...(learned ? { learned } : {}),
});
const unique = (voices: readonly UsedVoice[]): UsedVoice[] => [
    ...new Map(voices.map((voice) => [[voice.provider, voice.model, voice.name].join("/"), voice])).values(),
];

/** A clip that no script made, with a made voice in it: the terms of the voice and its label go with it. */
function voicePost(voices: readonly UsedVoice[], language: string | null): StudioPost {
    const offers = mediaOffers();
    const lines = voiceLines(language ?? "en", voices, offers);
    return {
        lines,
        faults: (caption) => [...voiceFaults(voices, offers), ...missingLines(lines, caption)],
        label: (own) => ({ made: true, reason: [voiceReason(voices), own?.reason].filter(Boolean).join(", ") }),
    };
}

/**
 * Null: no script and no program made anything of this clip. `movie` is the file that goes out: its voices and its build
 * count, and not those of the last build. Null: there is no file yet. A file is what its content is: a movie of the Studio
 * is known by its bytes, and a changed copy of one by the voice that is heard in it.
 */
export async function studioPost(
    {
        origin,
        voices: takenIn = [],
        language = null,
    }: Pick<Clip, "origin"> & Partial<Pick<Clip, "voices" | "language">>,
    platform: string,
    movie: string | null = null
): Promise<StudioPost | null> {
    const file = movie === null ? null : madeFile(movie);
    const inFile = movie === null ? [] : await voicesHeardIn(movie);
    const voices = unique([...takenIn, ...inFile.map(plainVoice)]);
    const copied = inFile.flatMap(({ scope }) => SCOPE.exec(scope ?? "")?.[1] ?? []);
    const videoId = origin?.kind === "studio" ? origin.video : (file?.video ?? copied[0]);

    if (videoId === undefined) {
        return voices.length > 0 ? voicePost(voices, language) : null;
    }

    const video: StudioVideo | undefined = listVideos().find(({ id }) => id === videoId);

    if (!video) {
        const message = `The script "${videoId}" of this clip is gone, so nobody can see what its voice and pictures allow.`;
        return {
            lines: [],
            faults: () => [{ status: "missing", message }],
            label: (own) => ({ made: true, reason: own?.reason ?? null }),
        };
    }

    const offers = mediaOffers();
    const heard = unique([...(file?.voices ?? voicesOf(video)), ...voices]);
    const label = madeByAiOf(video, heard);
    return {
        lines: [...dutyLines(video, offers, heard), ...(platform === "x" ? [] : sourceLines(video))],
        faults: (caption) => [
            ...(movie === null ? [] : fileFault(video, file, movie)),
            ...postFaults(video, offers, caption, heard),
        ],
        label: (own) => ({
            made: label.made || (own?.made ?? false),
            reason: [...new Set([label.reason, own?.reason ?? null])].filter(Boolean).join(", ") || null,
        }),
    };
}
