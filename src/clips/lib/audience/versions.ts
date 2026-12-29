import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { hashOf } from "@genesiscz/utils/ai/media/order";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import type { Clip } from "../clip";
import { masterOf, settled } from "../compilation/build";
import { homeAt, homeOf } from "../compilation/face-now";
import { planParts } from "../compilation/parts";
import { planOf } from "../compilation/store";
import { readJsonFile, writeJsonFile } from "../json-file";
import { clipDir } from "../paths";
import { type Audience, levelNamed } from "./levels";
import { sayOfLevel } from "./shown";

/**
 * One clip, two finished movies: an account that asks for a stricter level gets a version of its own, beside the movie of
 * the clip. The clip does not change, and neither does its level.
 */

export interface Version {
    level: Audience;
    title: string;
    /** What is hidden in it and not in the clip, in one sentence. */
    say: string;
    path: string;
    /** The file is there and shows the clip as it is now. */
    isMade: boolean;
    /** Of everything that is seen and heard in it. */
    key: string;
    /** Null for a video of many clips, which is joined from its parts. */
    edit: EditProject | null;
}

const madeSchema = z.object({ version: z.literal(1), key: z.string() });
const madePath = (path: string) => `${path}.json`;

export const versionPath = (clipId: string, level: Audience): string =>
    join(clipDir(clipId), "exports", level, `${clipId}.mp4`);

/** Written after the movie, so a stopped export never looks finished. */
export const noteVersion = ({ path, key }: Pick<Version, "path" | "key">): void => {
    writeJsonFile(madePath(path), madeSchema, { version: 1, key });
};

function versionOf(
    clipId: string,
    level: Audience,
    { of, say, edit }: { of: unknown; say: string; edit: Version["edit"] }
) {
    const path = versionPath(clipId, level);
    const key = hashOf(of).slice(0, 24);
    const isMade = existsSync(path) && readJsonFile(madePath(path), madeSchema)?.key === key;
    return { level, title: levelNamed(level).title, say, path, key, isMade, edit };
}

const stampOf = (path: string) => {
    const file = statSync(path, { throwIfNoEntry: false });
    return `${basename(path)} ${file?.size} ${file?.mtimeMs}`;
};

async function versionOfVideo(clip: Clip, id: string, level: Audience): Promise<Version | null> {
    const compilation = settled(id);
    const [own, strict] = [await planParts(compilation), await planParts(compilation, level)];
    const others = strict.filter(({ key }, index) => key !== own[index].key).length;

    if (others === 0) {
        return null;
    }

    const master = masterOf(compilation);
    const top = master ? stampOf(master.path) : null;
    const say = `Hides more in ${others} of its ${strict.length} clips.`;
    return versionOf(clip.id, level, { of: [strict.map(({ key }) => key), planOf(compilation), top], say, edit: null });
}

/** The version of a clip for an account of this level. Null: the clip's own movie is right for it. */
export async function planVersion(clip: Clip, level: Audience): Promise<Version | null> {
    if (clip.origin?.kind === "compilation") {
        return versionOfVideo(clip, clip.origin.compilation, level);
    }

    const home = await homeOf(clip);
    const { at } = await homeAt(clip, home, { audience: null, atLeast: level });

    if (!at) {
        return null;
    }

    const { revision: _revision, updatedBy: _updatedBy, ...drawn } = at.edit;
    return versionOf(clip.id, level, {
        ...{ of: [drawn, stampOf(clip.movie)], edit: at.edit },
        say: await sayOfLevel(clip.movie, at.look.audience),
    });
}
