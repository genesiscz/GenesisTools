import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { partPath, readPart } from "./part-files";
import { planParts } from "./parts";
import { makePart, type RenderMovie } from "./render-part";
import { readCompilation } from "./store";

/**
 * The whole clip of an entry as it looks in the shape of the video, as a movie. It is the part that a build renders for
 * an entry that plays all of its clip, so for such an entry it is there, and for a trimmed one it is one more render that
 * the next one of the same clip uses again. Seconds of it are seconds of the clip as it plays.
 */
export async function clipMovie({
    id,
    entry: entryId,
    render,
    signal,
}: {
    id: string;
    entry: string;
    render: RenderMovie;
    signal: AbortSignal;
}): Promise<{ path: string; seconds: number }> {
    const compilation = readCompilation(id);
    const entry = compilation.entries.find((item) => item.id === entryId);

    if (!entry) {
        throw new Error(`No entry ${entryId} in this video`);
    }

    const [plan] = await planParts({ ...compilation, entries: [{ ...entry, trim: null }] });

    if (plan.gone !== null) {
        throw new Error(plan.gone);
    }

    const format = formatNamed(compilation.format);
    const { lufs } = compilation.loudness;
    await makePart({ id, quality: "draft", format: format.id, lufs, plan, render, signal });
    const saved = readPart(id, "draft", plan.key);

    if (!saved) {
        throw new Error(`${plan.title}: the clip could not be drawn in this shape`);
    }

    return { path: partPath(id, "draft", plan.key), seconds: plan.wholeSec };
}
