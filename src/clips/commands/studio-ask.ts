import { resolve } from "node:path";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { movieOf } from "../lib/studio/build";
import { hasYes, proofOf, sceneFaults, sentenceCheck } from "../lib/studio/check";
import { extrasNow, isAccepted } from "../lib/studio/extras";
import { copyOf } from "../lib/studio/post";
import { proofKey } from "../lib/studio/proof";
import { acceptContent, acceptExtras, giveVerdict, OtherWords } from "../lib/studio/script";
import { spokenForm } from "../lib/studio/spoken";
import { readVideo } from "../lib/studio/store";
import type { StudioScene, StudioVideo } from "../lib/studio/types";

/** One sentence as a person has to see it: written, spoken, beside the words of its pages, with what code found. */
function sentenceText(video: StudioVideo, scene: StudioScene): string {
    const { facts } = video;
    const { open, differs } = sentenceCheck(video, scene);
    const quotes = scene.claims.flatMap(({ part, facts: used, sum }) => [
        `says: ${part}${sum ? ` (${sum})` : ""}`,
        ...facts.flatMap(({ id, quote, source }) =>
            used.includes(id) ? [`  ${video.sources.find((item) => item.id === source)?.site}: "${quote}"`] : []
        ),
    ]);
    const films = scene.shots.flatMap(({ see }) => (see.from === "movie" ? [`film: ${see.path}`] : []));
    return [
        "",
        differs ? `Written: ${scene.say}` : scene.say,
        ...(differs ? [`Said:    ${spokenForm(scene)}`] : scene.sayAs ? [`spoken: ${scene.sayAs}`] : []),
        ...(scene.spoken ? [`own recording: ${scene.spoken.path}`] : []),
        ...films,
        ...(quotes.length > 0 ? quotes : ["It claims nothing."]),
        ...sceneFaults(video, scene).map(({ why }) => `! ${why}`),
        ...open.map((why) => `? ${why}`),
    ].join("\n");
}

/** Shows each sentence beside the words of its sources and takes the yes or no of the person. */
async function askSentences(videoId: string): Promise<void> {
    for (const { id } of readVideo(videoId).scenes) {
        // Read anew each time: he thinks as long as he likes, and an agent can write meanwhile.
        for (let isAsked = true; isAsked; ) {
            const video = readVideo(videoId);
            const scene = video.scenes.find((item) => item.id === id);
            isAsked = false;

            if (!scene || hasYes(video, scene, "post")) {
                break;
            }

            const key = proofKey(proofOf(video, scene));
            out.println(sentenceText(video, scene));
            const holds = await p.confirm({ message: "Is this sentence true as it stands?", initialValue: false });

            try {
                await giveVerdict({ videoId, scene: id, key, holds, by: "person" });
            } catch (error) {
                if (!(error instanceof OtherWords)) {
                    throw error;
                }

                out.log.warn("Somebody changed this sentence while you read it. Here it is again.");
                isAsked = true;
            }
        }
    }
}

/** What is in the movie beside its sentences. He watches the file itself, so its path stands there. */
async function askMovie(videoId: string): Promise<void> {
    const video = readVideo(videoId);
    const movie = movieOf(video);
    const extras = await extrasNow(video, movie);

    if (!extras || isAccepted(video, extras)) {
        return;
    }

    out.println(
        ["", "Also in the movie:", ...extras.parts.map((part) => `  ${part}`), `Watch it: ${movie}`].join("\n")
    );

    if (await p.confirm({ message: "Did you watch it, and is all of it right?", initialValue: false })) {
        await acceptExtras({ videoId, key: extras.key });
    }
}

/** A file that another program changed. Nobody but him knows what it shows now. */
async function askCopy(videoId: string, path: string): Promise<void> {
    const movie = resolve(path);
    const seen = copyOf(movie);
    out.println(`\nWatch all of it: ${movie}`);

    if (!(await p.confirm({ message: "Did you watch it, and is all of it right?", initialValue: false }))) {
        return;
    }

    if (!seen || copyOf(movie)?.key !== seen.key) {
        throw new Error("The file changed while you watched it. Watch it again.");
    }

    await acceptContent({ videoId, key: seen.key, what: `a changed copy: ${movie}` });
}

/** Asks a person for every yes that a post of this video needs. False: nobody is there. */
export async function askEverything(videoId: string, copy?: string): Promise<boolean> {
    if (refuseWithoutPerson("A yes to what a video claims")) {
        return false;
    }

    await askSentences(videoId);
    await askMovie(videoId);

    if (copy) {
        await askCopy(videoId, copy);
    }

    return true;
}
