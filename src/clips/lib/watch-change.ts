import { slugOf } from "./find";
import { profileNamed } from "./prepare/source";
import { changeStreamerMemory, type StreamerMemory } from "./streamer-memory";
import type { TickDeps } from "./tick";
import { type Watch, watchSchema } from "./watch";

/** The one name of a streamer in the files: the one of his profile, else his name as it is written. */
export async function slugNamed(name: string): Promise<string> {
    return (await profileNamed(name))?.slug ?? slugOf(name);
}

export interface WatchChange {
    after?: Watch["after"];
    count?: number;
    /** false takes him out of the side list; what was chosen for him is forgotten. */
    watched?: boolean;
}

/** Changes what happens when a stream ends. From "nothing" to more, the wish counts from now on. */
export async function watchStreamer(
    slug: string,
    { after, count, watched = true }: WatchChange,
    { arm }: Pick<TickDeps, "arm">,
    now = new Date()
): Promise<StreamerMemory> {
    const memory = changeStreamerMemory(slug, (saved) => {
        if (!watched) {
            return { watch: null };
        }

        const old = saved.watch ?? watchSchema.parse({});
        const next = after ?? old.after;
        const isNewWish = next !== "nothing" && (old.after === "nothing" || old.since === null);
        return { watch: { after: next, count: count ?? old.count, since: isNewWish ? now.toISOString() : old.since } };
    });

    if (watched) {
        await arm();
    }

    return memory;
}
