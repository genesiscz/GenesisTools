import { z } from "zod";
import { changeJsonFile, readJsonFile } from "./json-file";
import { clipsDir } from "./paths";
import { channelsOf, profileNamed } from "./prepare/source";
import type { Ask } from "./service/areas/today/ask";
import type { StreamerRow } from "./service/areas/watch/protocol";
import { slugOf } from "./slug";
import { changeStreamerMemory, namesOf, readStreamerMemory } from "./streamer-memory";
import { watchSchema } from "./watch";

/** Two names of one streamer, and whom to watch: what the side list cannot know by itself. A person always decides. */

const SITES: Record<string, string> = { twitch: "Twitch", kick: "Kick", youtube: "YouTube" };
/** What a second name of the same person hangs behind his first one: "alice" and "alicetv". */
const TAIL = /(?:-?(?:tv|ttv|live|official|yt|youtube|clips))+$/u;
const bare = (name: string) => slugOf(name).replace(TAIL, "").replaceAll("-", "");

type Person = Pick<StreamerRow, "slug" | "name" | "watched" | "counts">;

/** Why this name is likely one of that streamer, as the end of a sentence; null when nothing says so. */
async function whySame(other: Person, main: Person): Promise<string | null> {
    const profile = await profileNamed(main.slug);
    const channel = profile
        ? channelsOf(profile).find(
              (item) => slugOf(item.channel.replace(/^.*\/@?/u, "").replace(/^@/u, "")) === other.slug
          )
        : undefined;

    if (channel) {
        return `the ${SITES[channel.site]} channel of ${main.name} is called ${other.name}`;
    }

    if (profile && profile.slug === main.slug && profile.aliases.some((alias) => slugOf(alias) === other.slug)) {
        return `${main.name} uses this name too, as the notes about him say`;
    }

    return bare(other.name).length > 2 && bare(other.name) === bare(main.name) ? "both have the same name" : null;
}

/** The one with a name of his own in the notes first, then the watched one, then the one with more clips. */
async function mainFirst(a: Person, b: Person): Promise<[Person, Person]> {
    const weight = async (one: Person) => {
        const hasProfile = (await profileNamed(one.slug))?.slug === one.slug;
        return (hasProfile ? 1e6 : 0) + (one.watched ? 1e5 : 0) + one.counts.clips;
    };
    return (await weight(b)) > (await weight(a)) ? [b, a] : [a, b];
}

/** Names in the side list that look like one person, each pair with the reason and one yes. */
export async function sameNameAsks(people: readonly Person[]): Promise<Ask[]> {
    const asks: Ask[] = [];

    for (const [index, first] of people.entries()) {
        for (const second of people.slice(index + 1)) {
            const [main, other] = await mainFirst(first, second);
            const isSettled =
                readStreamerMemory(main.slug).notSame.includes(other.slug) ||
                readStreamerMemory(other.slug).notSame.includes(main.slug);
            const why = isSettled ? null : await whySame(other, main);

            if (!why) {
                continue;
            }

            asks.push({
                key: `same:${main.slug}:${other.slug}`,
                text: `Is ${other.name} the same person as ${main.name}?`,
                costs: `${why[0].toUpperCase()}${why.slice(1)}.`,
                answers: [
                    {
                        label: "Yes, put them together",
                        method: "streamer.join",
                        params: { streamer: other.slug, into: main.slug },
                        done:
                            other.watched && !main.watched
                                ? `${other.name} is ${main.name} now. Nothing is made by itself until you choose it for ${main.name}.`
                                : `${other.name} is ${main.name} now.`,
                        undo: { method: "streamer.separate", params: { streamer: other.slug } },
                    },
                    {
                        label: "No, two people",
                        method: "streamer.apart",
                        params: { streamer: other.slug, from: main.slug },
                    },
                ],
                about: { streamer: main.slug },
            });
        }
    }

    return asks;
}

const MOST_NAMES = 3;
const listed = (names: readonly string[]) =>
    names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Whose clips are here and whose next stream nobody would notice. A name that may be a second one waits for that answer. */
export function watchAsks(people: readonly StreamerRow[], doubted: ReadonlySet<string>): Ask[] {
    const open = people
        .filter(({ slug, watched, verdict, counts }) => {
            return !watched && counts.clips > 0 && verdict !== "forbidden" && !doubted.has(slug);
        })
        .slice(0, MOST_NAMES);

    if (open.length === 0) {
        return [];
    }

    const names = open.map(({ name }) => name);
    return [
        {
            key: `watch:${open.map(({ slug }) => slug).join(",")}`,
            text: `You have clips of ${listed(names)}. Shall I watch ${open.length === 1 ? "him" : "them"}?`,
            costs: "Then each new stream shows here by itself.",
            answers: open.map(({ slug, name }) => ({
                label: `Watch ${name}`,
                method: "streamer.watch",
                params: { streamer: slug, watched: true },
                done: `${name} is watched. His next stream shows on Today.`,
                undo: { method: "streamer.watch", params: { streamer: slug, watched: false } },
            })),
            about: open.length === 1 ? { streamer: open[0].slug } : {},
        },
    ];
}

/** One answer "these are one person", with what it changed, so that it can be taken back exactly. */
const joinSchema = z.object({
    name: z.string(),
    /** The name that he chose, and the one that the names stand under, which differ when it was joined itself. */
    said: z.string(),
    into: z.string(),
    /** Every name that the answer moved, with whose it was before. */
    moved: z.array(z.object({ name: z.string(), was: z.string().nullable() })),
    /** How `into` was watched before the answer, and how the answer left it. */
    watch: z.object({ was: watchSchema.nullable(), now: watchSchema.nullable() }),
});
type Join = z.infer<typeof joinSchema>;
const joinsSchema = z.object({ version: z.literal(1), joins: z.array(joinSchema).default([]) });

const joinsPath = () => clipsDir("joins.json");
const readJoins = (): Join[] => readJsonFile(joinsPath(), joinsSchema)?.joins ?? [];
const changeJoins = (change: (joins: Join[]) => Join[]) =>
    changeJsonFile(joinsPath(), joinsSchema, (saved) => ({ version: 1 as const, joins: change(saved?.joins ?? []) }));

/** Looked at, and nothing made by itself: what a name gets whose other name was watched, but not this one. */
const quietWatch = (count: number) => watchSchema.parse({ after: "nothing", count });

/**
 * From now on this name is one of that streamer. What was learned under it stays in its file and comes back with it.
 * The answer never makes the app do more by itself: the watching of the other name stays with that name.
 */
export function joinStreamer(slug: string, into: string): void {
    const main = readStreamerMemory(into).sameAs ?? into;

    if (main === slug) {
        throw new Error("A streamer cannot be put together with himself.");
    }

    if (readStreamerMemory(slug).sameAs === main) {
        return;
    }

    // Names that were put to this one before go on with it.
    const moved = [...namesOf(slug), slug].map((name) => ({ name, was: readStreamerMemory(name).sameAs }));
    const watch = readStreamerMemory(main).watch;
    const [theirs] = moved.flatMap(({ name }) => readStreamerMemory(name).watch ?? []);
    const now = watch ?? (theirs ? quietWatch(theirs.count) : null);
    changeJoins((joins) => [...joins, { name: slug, said: into, into: main, moved, watch: { was: watch, now } }]);

    for (const { name } of moved) {
        changeStreamerMemory(name, () => ({ sameAs: main }));
    }

    if (!watch && now) {
        changeStreamerMemory(main, () => ({ watch: now }));
    }
}

/**
 * Takes the newest answer about this name back: every name is whose it was, and the watching is what it was, unless he
 * chose something else since then. An answer that a later one stands on cannot be taken back alone.
 */
export function separateStreamer(slug: string): void {
    const joins = readJoins();
    const index = joins.findLastIndex((join) => join.name === slug);
    const join = joins[index];

    // Put together before answers were written down.
    if (!join) {
        changeStreamerMemory(slug, () => ({ sameAs: null }));
        return;
    }

    const names = new Set(join.moved.map(({ name }) => name));
    const later = joins
        .slice(index + 1)
        .find((other) => names.has(other.said) || other.moved.some(({ name }) => names.has(name)));

    if (later) {
        throw new Error(
            `First take back that ${later.name} is ${later.said}: you said that after this one, and it stands on it.`
        );
    }

    for (const { name, was } of join.moved) {
        changeStreamerMemory(name, (now) => (now.sameAs === join.into ? { sameAs: was } : {}));
    }

    const rest = joins.toSpliced(index, 1);

    if (Bun.deepEquals(readStreamerMemory(join.into).watch, join.watch.now)) {
        // Another answer may still stand under the same name, with a name that is watched.
        const [theirs] = rest
            .filter((other) => other.into === join.into)
            .flatMap(({ moved }) => moved.flatMap(({ name }) => readStreamerMemory(name).watch ?? []));
        changeStreamerMemory(join.into, () => ({
            watch: join.watch.was ?? (theirs ? quietWatch(theirs.count) : null),
        }));
    }

    changeJoins(() => rest);
}

/** He said that these are two people, so nobody asks again. */
export const keepApart = (slug: string, from: string) =>
    changeStreamerMemory(slug, ({ notSame }) => ({ notSame: [...new Set([...notSame, from])] }));
