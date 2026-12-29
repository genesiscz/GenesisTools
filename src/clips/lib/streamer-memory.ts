import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { foldWord } from "@genesiscz/utils/recording-editor/transcript-cuts";
import { z } from "zod";
import { boxSchema } from "./facts";
import { heardWordSchema } from "./heard-list";
import { changeJsonFile, readEach, readJsonFile } from "./json-file";
import { clipLookSchema } from "./look";
import { paramValuesSchema } from "./params";
import { clipsDir, streamerPath } from "./paths";
import { momentKeys } from "./reasons";
import type { WordPair } from "./said-pairs";
import { knownSceneSchema } from "./scenes/spans";
import { type Watch, watchSchema } from "./watch";

/** What the tool learned about one streamer. Asked or measured once, then used for every later clip. */
export const streamerMemorySchema = z.object({
    version: z.literal(1),
    slug: z.string(),
    webcamBox: boxSchema.nullable().default(null),
    /** Windows that a scan found and a person said are not the webcam. */
    notWebcam: z.array(boxSchema).default([]),
    /** The scenes of this streamer: where the camera, the game and the overlays stood in earlier clips. */
    scenes: z.array(knownSceneSchema).default([]),
    /** Height of the captions, 0..1 from the top. */
    captionY: z.number().min(0).max(1).nullable().default(null),
    /** Accepted and dropped proposals per effect: five drops in a row silence it. */
    effects: z
        .record(
            z.string(),
            z.object({ accepted: z.number().int(), dropped: z.number().int(), droppedInARow: z.number().int() })
        )
        .default({}),
    /** Words and emotes of this chat, beside the lists of the language. */
    words: z.record(z.string(), z.array(z.string())).default({}),
    /** Words that a person or an agent corrected, for the transcripts that come later (heard-list.ts). */
    heard: z.array(heardWordSchema).default([]),
    /** By a word in small letters: the clips in which he turned it over, and whether he was asked about it (audience/learned-words.ts). */
    turned: z
        .record(
            z.string(),
            z.object({ heard: z.array(z.string()), hidden: z.array(z.string()), asked: z.boolean().optional() })
        )
        .default({}),
    /** What a person wants in every clip of this streamer: the controls of each effect, and the big switches. */
    values: z.record(z.string(), paramValuesSchema).default({}),
    look: clipLookSchema.partial().default({}),
    /** "never": a person does not want the cut-out head of this streamer on any card. */
    cutout: z.enum(["auto", "never"]).default("auto"),
    /** "never": no video names the viewers who made clips of this streamer (clipper.ts). */
    clippers: z.enum(["named", "never"]).default("named"),
    ...momentKeys,
    /** What happens when a stream ends. Null: he is not in the side list. */
    watch: watchSchema.nullable().default(null),
    /** Where he streams. Only for somebody without a profile in the notes; a profile wins. */
    pages: z
        .array(z.object({ site: z.enum(["twitch", "kick", "youtube"]), handle: z.string(), url: z.string() }))
        .default([]),
    /** Which of the marks for streamers is his. The skin knows what colour that is. */
    mark: z.number().int().min(0).nullable().default(null),
    /** A person said that this name is another one of that streamer (same-person.ts). */
    sameAs: z.string().nullable().default(null),
    /** Names that look like his, and a person said that they are somebody else. */
    notSame: z.array(z.string()).default([]),
});
export type StreamerMemory = z.infer<typeof streamerMemorySchema>;

export function readStreamerMemory(slug: string): StreamerMemory {
    return readJsonFile(streamerPath(slug), streamerMemorySchema) ?? fresh(slug);
}

const fresh = (slug: string) => streamerMemorySchema.parse({ version: 1, slug });

/** Words of one streamer that are kept; the newest ones. */
const MOST_WORDS = 200;

/** Changes what is known of a streamer. The change gets what the file holds now, never what was read before. */
export function changeStreamerMemory(
    slug: string,
    change: (now: StreamerMemory) => Partial<StreamerMemory>
): StreamerMemory {
    return changeJsonFile(streamerPath(slug), streamerMemorySchema, (saved) => {
        const now = saved ?? fresh(slug);
        return { ...now, ...change(now) };
    });
}

/** Remembers corrected words. A correction that goes back to the old form takes the entry out. */
export function learnWords(
    streamer: string,
    pairs: ReadonlyArray<Pick<WordPair, "was" | "now">>,
    { always = false, now = new Date() }: { always?: boolean; now?: Date } = {}
): void {
    const wanted = new Map(pairs.map((pair) => [`${foldWord(pair.was)} ${foldWord(pair.now)}`, pair]));

    if (wanted.size === 0) {
        return;
    }

    changeStreamerMemory(streamer, (memory) => {
        let heard = memory.heard;

        for (const { was, now: right } of wanted.values()) {
            const [wrong, form] = [foldWord(was), foldWord(right)];
            const back = heard.some((item) => foldWord(item.wrong) === form && foldWord(item.right) === wrong);
            const known = heard.find((item) => foldWord(item.wrong) === wrong && foldWord(item.right) === form);

            if (back) {
                heard = heard.filter((item) => !(foldWord(item.wrong) === form && foldWord(item.right) === wrong));
            } else if (known) {
                heard = heard.map((item) =>
                    item === known ? { ...item, times: item.times + 1, always: item.always || always } : item
                );
            } else {
                heard = [...heard, { wrong, right: right.toLowerCase(), times: 1, always, at: now.toISOString() }];
            }
        }

        return { heard: heard.slice(-MOST_WORDS) };
    });
}

/** Everybody whose streams are looked for. */
export const watchedStreamers = (): Array<{ slug: string; watch: Watch }> =>
    memories().flatMap(({ slug, watch, sameAs }) => (watch && !sameAs ? [{ slug, watch }] : []));

/** The other names that a person put to this streamer. */
export const namesOf = (slug: string): string[] =>
    memories().flatMap((memory) => (memory.sameAs === slug ? [memory.slug] : []));

/** What is known of every streamer. A file that does not read is left out and named in the log. */
function memories(): StreamerMemory[] {
    const root = clipsDir("streamers");
    const paths = existsSync(root) ? readdirSync(root).filter((name) => name.endsWith(".json")) : [];
    return readEach(
        paths.map((name) => join(root, name)),
        (path) => readJsonFile(path, streamerMemorySchema)
    ).flatMap((row) => {
        if (!row.ok) {
            logger.warn({ path: row.path, why: row.why }, "[clips] what is known of a streamer does not read");
            return [];
        }

        return row.value ? [row.value] : [];
    });
}
