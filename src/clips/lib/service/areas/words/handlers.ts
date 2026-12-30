import { openProject } from "@app/recorder/lib/edit";
import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { spokenLines } from "../../../agent/spoken";
import { onClip } from "../../../clip-line";
import { looseWords } from "../../../loose-words";
import { piecesOf } from "../../../pieces";
import { correctWords, lineFix, replaceFix } from "../../../recorrect";
import { setWholeStreamWords, wholeStreamWords } from "../../../settings";
import { plainWarnings } from "../../plain-warnings";
import type { clipsApi } from "../../protocol";
import { type DoorParts, type Shape, shapeDoors } from "../../shape-doors";

type WordsMethod =
    | "clip.words"
    | "clip.words.loose"
    | "clip.words.set"
    | "clip.words.replace"
    | "words.settings.get"
    | "words.settings.set";

export function wordsHandlers(parts: DoorParts): Pick<RpcHandlers<typeof clipsApi, object>, WordsMethod> {
    const { clipOf, changed } = parts;
    const doors = shapeDoors(parts);
    const linesOf = async (movie: string) => ({
        lines: (spokenLines(movie, (await openProject(movie)).project) ?? []).map((line) => ({
            n: line.n,
            fromSec: line.fromSec,
            toSec: line.toSec,
            text: line.text,
            fixed: line.fixed,
            words: line.words.map(({ fromSec, toSec, text }) => ({ fromSec, toSec, text })),
        })),
    });
    /** The words are one thing in every shape, so a correction always goes to the clip itself. */
    const write = ({ clipId, format }: Shape, work: (movie: string) => ReturnType<typeof correctWords>) => {
        const { movie } = clipOf(clipId);
        return onClip(movie, async () => {
            const answer = await doors.inClip({ clipId, format }, work);
            changed({ what: "clip", id: clipId });
            return { ...answer, warnings: plainWarnings(answer.warnings), ...(await linesOf(movie)) };
        });
    };

    return {
        "words.settings.get": async () => ({ wholeStream: await wholeStreamWords() }),
        "words.settings.set": async ({ wholeStream }) => {
            await setWholeStreamWords(wholeStream);
            return { wholeStream };
        },
        "clip.words": ({ clipId }) => linesOf(clipOf(clipId).movie),
        "clip.words.loose": async ({ clipId, pauseSec }) => {
            const { movie, language } = clipOf(clipId);
            const { project } = await openProject(movie);
            const words = (spokenLines(movie, project) ?? []).flatMap((line) => line.words);
            return looseWords(words, { plays: piecesOf(project), language: language ?? null, pauseSec });
        },
        "clip.words.set": ({ clipId, format, n, text, also = [], always }) =>
            write({ clipId, format }, async (movie) => {
                const fixes = await Promise.all(
                    [{ n, text }, ...also].map((line) => lineFix(movie, line.n, line.text))
                );
                const say = fixes.map((fix) => fix.say).join(", ");
                return correctWords(
                    movie,
                    fixes.flatMap((fix) => fix.ops),
                    { say, always }
                );
            }),
        "clip.words.replace": async ({ clipId, format, find, replace, always }) => {
            let replaced = 0;
            const answer = await write({ clipId, format }, async (movie) => {
                const fix = await replaceFix(movie, find, replace);
                replaced = fix.replaced;
                return correctWords(movie, fix.ops, { say: fix.say, always });
            });
            return { ...answer, replaced };
        },
    };
}
