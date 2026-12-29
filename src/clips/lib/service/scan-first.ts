import type { RpcTable } from "@genesiscz/utils/api-descriptor";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import type { Clip } from "../clip";
import { actorSchema } from "../decision";
import { NotScanned } from "../not-scanned";
import { plainRefusal } from "./failed-words";
import type { HandlerContext } from "./handlers";
import type { JobQueue } from "./jobs";
import type { ClipDetail } from "./protocol";

const { log } = logger.scoped("clips-service");

/** A change that waits for the scan of its clip. It lies in the job file, so it goes in also after a new start of the service. */
export const waitingChange = z.object({ method: z.string(), params: z.unknown(), by: actorSchema });
export type WaitingChange = z.infer<typeof waitingChange>;

/** The changes of a clip that answer with the clip as it is afterwards. */
const CHANGES = new Set([
    ...["clip.look", "proposal.tune", "proposal.reset", "effect.add", "effect.when", "captions.set"],
    ...["layout.set", "layout.border", "layout.reset"],
]);
const ofClip = z.looseObject({ clipId: z.string() });

/**
 * A file in jobs/ is no way to click. The change in it runs without the look at who calls (confirmed.ts), so only the
 * changes of a clip may wait there: none of them needs a person, and none of them leaves this Mac.
 */
export function assertMayWait({ method }: WaitingChange): void {
    if (!CHANGES.has(method)) {
        throw new Error("This needs the click of a person. Nothing was changed.");
    }
}

/** How long a scan takes for a clip of this length, in the words of a person. */
export function scanTime(durationSec: number): string {
    const minutes = Math.round(durationSec / 45);
    return minutes <= 1 ? "about a minute" : `about ${minutes} minutes`;
}

function told(error: unknown, method: string): unknown {
    const plain = plainRefusal(error);

    if (plain !== error) {
        log.warn({ error, method }, "a call failed, and the window gets a sentence for it");
    }

    return plain;
}

/**
 * Every call of the window goes through here. A change on a clip that nobody scanned starts the scan and answers with its
 * job, and the change goes in when the scan is done. An error is a sentence, and the words of the program stand beside it.
 */
export function forWindow(
    table: RpcTable<HandlerContext>,
    {
        jobs,
        clipOf,
        detail,
    }: { jobs: JobQueue; clipOf: (clipId: string) => Clip; detail: (clipId: string) => Promise<ClipDetail> }
): RpcTable<HandlerContext> {
    return {
        methods: table.methods,
        has: (method) => table.has(method),
        call: async (method, params, context) => {
            try {
                return await table.call(method, params, context);
            } catch (error) {
                if (!(error instanceof NotScanned) || !CHANGES.has(method)) {
                    throw told(error, method);
                }

                const clip = clipOf(ofClip.parse(params).clipId);
                const change: WaitingChange = { method, params, by: context.by() };
                const job = jobs.add({
                    kind: "clip.scan",
                    label: `Looks for his face first, ${scanTime(clip.durationSec)}`,
                    target: { clipId: clip.id },
                    params: { clipId: clip.id, change },
                    by: change.by,
                });
                return { ...(await detail(clip.id)), warnings: [], job };
            }
        },
    };
}
