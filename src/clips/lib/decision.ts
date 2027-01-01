import { z } from "zod";
import type { PostState } from "./publishers/post-record";

export const actorSchema = z.object({
    kind: z.enum(["person", "agent", "app"]),
    /** The harness of an agent ("claude"), or the rule of the app ("watch streamer-a"). */
    name: z.string().nullable(),
    session: z.string().nullable(),
});
export type Actor = z.infer<typeof actorSchema>;

/** Keep or Drop. Only a person or an agent says it; the app never writes one, not even when it cuts the moment. */
export const decisionSchema = z.object({ is: z.enum(["kept", "dropped"]), by: actorSchema, at: z.string() });
export type Decision = z.infer<typeof decisionSchema>;

/** The one word that every page shows for a clip. It is computed and never saved. */
export type ClipStage = "new" | "kept" | "dropped" | "planned" | "out";

/** A post that waits, moves or needs him makes the clip "planned". One that failed says nothing about the clip. */
export function stageOf(decision: Decision | null, posts: ReadonlyArray<{ state: PostState }>): ClipStage {
    if (posts.some((post) => post.state === "published")) {
        return "out";
    }

    return posts.some((post) => post.state !== "failed") ? "planned" : (decision?.is ?? "new");
}
