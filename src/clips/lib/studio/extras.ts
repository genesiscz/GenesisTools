import { existsSync } from "node:fs";
import { basename } from "node:path";
import { exportInputsOf, openProject } from "@app/recorder/lib/edit";
import { hashOf } from "@genesiscz/utils/ai/media/order";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { editMark, editMarks } from "../clip-state";
import { isMadeSound } from "../sounds";
import { contentOf, type MadeFile, madeFile, type Part } from "./made-files";
import type { Need } from "./needs";
import type { StudioVideo } from "./types";

/**
 * What is in a movie beside its sentences: a music, a made picture, a change of the edit. A person says yes to all of it at
 * once, after he watched it, and his yes names the content of every file. Another file under the same name, a new sound or a
 * changed text is another movie, and it needs a new yes.
 */
export interface Extras {
    key: string;
    /** In words: "the music \"Song\"". */
    parts: string[];
}

export const extrasOf = (parts: readonly Part[]): Extras | null =>
    parts.length === 0
        ? null
        : { key: hashOf(parts.map(({ sha }) => sha).sort()).slice(0, 24), parts: parts.map(({ what }) => what) };

export const isAccepted = ({ accepted }: Pick<StudioVideo, "accepted">, extras: Extras | null): boolean =>
    extras === null || accepted.some(({ key }) => key === extras.key);

/** The parts that a build puts in: the music, and every picture that a service made after the yes to its sentence. */
export function partsOfBuild(
    { music, found, scenes }: Pick<StudioVideo, "music" | "found" | "scenes">,
    needs: readonly Need[]
): Part[] {
    const song = found.find(({ id }) => id === music?.found);
    const numberOf = (scene: string) => scenes.findIndex(({ id }) => id === scene) + 1;
    return [
        ...(song ? [{ what: `the music "${song.title}"`, sha: song.file.sha }] : []),
        ...needs.flatMap(({ scene, part, order }) =>
            part !== "voice" && order?.file
                ? [{ what: `the made picture of sentence ${numberOf(scene)}`, sha: order.file.sha }]
                : []
        ),
    ];
}

export interface EditState {
    /** The edit with the content of every file that it plays. */
    state: string;
    /** Rises with every change, so that a change that was taken back is seen too. */
    revision: number;
    /** The files that the edit plays beside the movie. */
    files: string[];
    project: EditProject;
}

export async function editStateOf(movie: string): Promise<EditState> {
    const { project } = await openProject(movie);
    const files = [...new Set(exportInputsOf(project))].filter(
        (path) => path !== project.source.video && existsSync(path)
    );
    const state = hashOf([editMark(project), files.map((path) => [basename(path), contentOf(path)])]).slice(0, 24);
    return { state, revision: project.revision, files, project };
}

/** What somebody put into the edit, as he would name it. */
function changeOf({ project, state }: EditState, own: ReadonlySet<string>): Part {
    const { voiceovers = [], music } = project.audio;
    const isOwn = (file: string) => existsSync(file) && (isMadeSound(file) || own.has(contentOf(file)));
    const names = [
        ...voiceovers
            .filter(({ file }) => !isOwn(file))
            .map(({ file, label }) => `the sound "${label ?? basename(file)}"`),
        ...(music && !isOwn(music.file) ? [`the music "${basename(music.file)}"`] : []),
        ...(project.layers?.media ?? []).map(({ file, name }) => `the layer "${name ?? basename(file)}"`),
    ];
    return {
        what: ["what was changed in the edit", names.slice(0, 5).join(", ")].filter(Boolean).join(": "),
        sha: state,
    };
}

/** Everything beside the sentences in what an export of this movie would play now. */
export function partsOfEdit(from: MadeFile, video: StudioVideo, edit: EditState): Part[] {
    const { built } = video;
    const own = new Set(withMusic(video, from.parts).map(({ sha }) => sha));
    // An older version noted only the mark of the edit, and that names no content.
    const isOwn =
        built?.editState === null
            ? editMarks(edit.project).includes(built.edit) &&
              edit.files.every((path) => isMadeSound(path) || own.has(contentOf(path)))
            : built?.editState === edit.state;
    return isOwn && built?.key === from.build ? from.parts : [...from.parts, changeOf(edit, own)];
}

/** A row of before 2026-12-28 13:00 says only that somebody changed the edit. */
export const partsOf = ({ parts, edited, sha }: Pick<MadeFile, "parts" | "edited" | "sha">): Part[] =>
    parts.length === 0 && edited ? [{ what: "what was changed in the edit", sha }] : parts;

/** With the music of the script, which a movie of an older version plays and does not name. */
const withMusic = (video: StudioVideo, parts: readonly Part[]): Part[] => [
    ...partsOfBuild(video, []).filter(({ sha }) => !parts.some((part) => part.sha === sha)),
    ...parts,
];

/** What a person has to watch in this file of a video; null: nothing beside its sentences. */
export const extrasIn = (video: StudioVideo, file: MadeFile): Extras | null =>
    extrasOf(withMusic(video, partsOf(file)));

/** The same for the movie of the last build with its edit of now. Null: nothing, or there is no movie yet. */
export async function extrasNow(video: StudioVideo, movie: string): Promise<Extras | null> {
    const from = existsSync(movie) ? madeFile(movie) : null;
    return from
        ? extrasIn(video, { ...from, parts: partsOfEdit(from, video, await editStateOf(movie)), edited: false })
        : null;
}
