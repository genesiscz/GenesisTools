import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { editPathOf, openProject } from "@app/recorder/lib/edit";
import { exportAnswerSchema, exportArgv, type FaceRun, faceAnswer } from "@app/recorder/lib/library";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { voicesHeardIn } from "@genesiscz/utils/ai/media/voice-prints";
import { heavyTurn } from "@genesiscz/utils/process/heavy-turn";
import { projectFileText, readProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { AUDIENCES, type Audience } from "./audience/levels";
import { noteVersion, planVersion, type Version } from "./audience/versions";
import type { Clip } from "./clip";
import { clipFormat } from "./clip-context";
import { onClip } from "./clip-line";
import { acceptProposals } from "./clip-proposals";
import { exportCompilation } from "./compilation/export";
import { portraitFrame } from "./effects/portrait";
import { type ExportLoudness, type ExportSound, evenSound, whyKept } from "./export-loudness";
import { readLost } from "./movie-back";
import { clipDir } from "./paths";
import { exportLoudness } from "./settings";
import { editStateOf, partsOfEdit } from "./studio/extras";
import { contentOf, type MadeFile, madeFile, noteMade } from "./studio/made-files";
import { readVideo } from "./studio/store";
import { renewVoice } from "./voice";

export interface ExportDeps {
    renderExport: (argv: string[], signal: AbortSignal) => Promise<FaceRun>;
}

interface ExportRequest {
    clip: Clip;
    variant?: string;
    /** Only for this export; else the setting says it. */
    loudness?: ExportLoudness;
    /**
     * The level of the account that it is for. A clip that is more open gets a version of its own beside its movie, and
     * the clip does not change (audience/versions.ts).
     */
    atLeast?: Audience;
    deps: ExportDeps;
    signal: AbortSignal;
}

export interface ClipExport {
    path: string;
    loudness: ExportSound;
    /** The sentence about the parts that the clip's movie lost: there the file is silent and its picture stands. */
    lost?: string;
}

/** Renders the clip upright in full size into its folder of exports, as loud as the apps play it. */
export function exportClip(request: ExportRequest): Promise<ClipExport> {
    const { origin } = request.clip;

    // Its movie is only the draft that the editor plays.
    if (origin?.kind === "compilation") {
        const { deps, signal, atLeast } = request;
        return exportCompilation({ id: origin.compilation, deps, signal, atLeast });
    }

    return heavyTurn("Clips exports a clip", () => exportNow(request), { signal: request.signal });
}

/** The edit that is drawn and where its movie goes: the one of the clip, or its version for a stricter account. */
async function wantedOf({ clip, variant, atLeast }: ExportRequest): Promise<{
    edit: string;
    out: string;
    version: Version | null;
}> {
    const version = atLeast ? await planVersion(clip, atLeast) : null;

    if (!version?.edit) {
        const name = `${clip.id}${variant ? `-${variant.replaceAll(":", "-")}` : ""}.mp4`;
        return { edit: editPathOf(clip.movie), out: join(clipDir(clip.id), "exports", name), version: null };
    }

    const edit = version.path.replace(/\.mp4$/u, ".edit.json");
    mkdirSync(dirname(edit), { recursive: true });
    writeProject(edit, version.edit);
    return { edit, out: version.path, version };
}

/** Throws away what a killed export left: the renderer writes beside the finished movie, under a hidden name. */
export function clearHalfExports(clipId: string): void {
    const exports = join(clipDir(clipId), "exports");

    for (const dir of [exports, ...AUDIENCES.map((level) => join(exports, level))].filter((path) => existsSync(path))) {
        for (const name of readdirSync(dir).filter((item) => item.startsWith(".") && item.includes(".part"))) {
            unlinkSync(join(dir, name));
        }
    }
}

/**
 * The build that this movie is from, or null for a clip that no script made. A movie of the Studio whose build was cut off,
 * or that somebody replaced by hand, is none: nobody knows what it says, so it is not exported.
 */
function buildOf({ origin, movie }: Clip): MadeFile | null {
    const from = madeFile(movie);

    if (origin?.kind === "studio" && (!from || readVideo(from.video).building)) {
        throw new Error("The build of this video runs, or it was cut off. Build it again, and then export it.");
    }

    return from;
}

/** A clip nobody edited yet still comes out upright, and the app reads the paths of a copied or moved home from the file. */
const readyEdit = (movie: string): Promise<void> =>
    onClip(movie, async () => {
        const opened = await openProject(movie);

        if (opened.fresh) {
            await applyEdit(movie, [portraitFrame()]);
        } else if (projectFileText(readProject(opened.path)) !== projectFileText(opened.project)) {
            writeProject(opened.path, opened.project, opened.project.updatedBy);
        }
    });

/** The voices of programs in the sounds that an edit plays. */
async function voicesOfFiles(files: readonly string[], signal: AbortSignal): Promise<MadeFile["voices"]> {
    const heard = [];

    for (const file of files) {
        heard.push(...(await voicesHeardIn(file, signal)));
    }

    return heard.map(({ provider, model, name }) => ({ provider, model, name }));
}

async function exportNow(request: ExportRequest): Promise<ClipExport> {
    const { clip, variant, loudness, deps, signal } = request;
    const from = buildOf(clip);

    if (variant) {
        await acceptProposals(clip.movie, [variant]);
    }

    await readyEdit(clip.movie);

    const lost = await readLost(clip, signal);
    const { edit, out, version } = await wantedOf(request);
    await renewVoice(readProject(edit), signal);
    // The last step before the renderer reads the edit, so a change while it runs counts as one.
    const before = from && (await editStateOf(clip.movie));
    const dir = dirname(out);
    mkdirSync(dir, { recursive: true });
    signal.throwIfAborted();
    // Rendered beside the file and renamed, so a cancelled or failed export never looks like a finished one. The renderer
    // writes over no file, so each try has its own name: one that a killed service left behind stops nobody.
    const part = join(dir, `.${basename(out, ".mp4")}.part-${randomUUID().slice(0, 8)}.mp4`);

    try {
        const size = clipFormat(readProject(edit)).full;
        const run = await deps.renderExport(exportArgv(edit, part, size), signal);
        const answer = faceAnswer(run, exportAnswerSchema, "export");

        if (!answer.ok) {
            throw new Error(answer.error ?? "the export failed");
        }

        const kept = whyKept(clip, loudness ?? (await exportLoudness()));
        const sound = await evenSound({ movie: part, kept, signal });

        if (from) {
            if (buildOf(clip)?.sha !== from.sha) {
                throw new Error("The video was built again while it was exported. Export it again.");
            }

            // The renderer reads the edit and its files when it likes, so they have to be the same ones at its end.
            const now = await editStateOf(clip.movie);

            if (!before || now.state !== before.state || now.revision !== before.revision) {
                throw new Error("Somebody changed the edit while it was exported. Export it again.");
            }

            const { video, build } = from;
            const parts = partsOfEdit(from, readVideo(video), now);
            // A voice under a loud picture may not be heard in the export any more, and it is in there.
            const voices = [...from.voices, ...(await voicesOfFiles(now.files, signal))];
            const edited = parts.length > from.parts.length;
            noteMade({ video, sha: contentOf(part), is: "export", build, voices, edited, parts });
        }

        renameSync(part, out);

        if (version) {
            noteVersion(version);
        }

        return { path: out, loudness: sound, ...(lost ? { lost: lost.say } : {}) };
    } finally {
        // The renderer leaves its own temporary files beside the output when it is ended.
        for (const name of readdirSync(dir).filter((item) => item.startsWith(basename(part, ".mp4")))) {
            unlinkSync(join(dir, name));
        }
    }
}
