import { existsSync } from "node:fs";
import { basename } from "node:path";
import { computeEdit } from "@app/recorder/lib/edit";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { MOVIE_SOUND, voiceLane, voiceWithoutMusic } from "../effects/music-out";
import { readSavedFacts } from "../facts";
import { hasMusic, voicePathFor } from "../voice";
import type { ClipMusic } from "./types";

/**
 * The music that plays in the clips of a video themselves. A site can mute or block the whole video for one song in one
 * clip, so one choice of the video takes it out of all of them. The clips stay as they are.
 */

export const CLIP_MUSIC_STATES = [
    /** No music was heard, or somebody put another sound in its place. */
    "none",
    /** Music plays, and the voice could be kept without it. */
    "plays",
    /** Only the voice plays. */
    "out",
    /** Music plays, and the voice cannot be taken out of it well enough. */
    "stays",
    /** Nobody listened to this clip yet. */
    "unknown",
] as const;
export type ClipMusicState = (typeof CLIP_MUSIC_STATES)[number];

/** The edit of a clip with the music that the video wants in it, and what plays then. */
export async function withClipMusic(
    { movie }: Pick<Clip, "movie">,
    edit: EditProject,
    wanted: ClipMusic
): Promise<{ edit: EditProject; music: ClipMusicState }> {
    const voice = voicePathFor(movie);
    const own = edit.audio.lanes?.find(({ id }) => id === MOVIE_SOUND);

    if (own?.file) {
        return { edit, music: basename(own.file) === basename(voice) ? "out" : "none" };
    }

    const facts = readSavedFacts(movie);

    if (!facts || own?.muted || !hasMusic(facts)) {
        return { edit, music: facts ? "none" : "unknown" };
    }

    const alone = voiceWithoutMusic(facts);

    if (!alone || !existsSync(voice)) {
        return { edit, music: "stays" };
    }

    if (wanted === "keep") {
        return { edit, music: "plays" };
    }

    const { project } = await computeEdit({ project: edit, ops: [voiceLane(alone)], fresh: false });
    return { edit: project, music: "out" };
}
