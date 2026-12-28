import { prepareClips } from "../prepare";
import { LIVE_PREPARE } from "../prepare/live";
import type { PrepareRun } from "../prepare/state";
import type { Eyes } from "./area";
import { type ClipRow, clipRows, within } from "./start";

const PREPARE_MS = 90 * 60_000;

export interface Prepared {
    state: PrepareRun["state"];
    message: string | null;
    ready: number;
    failed: number;
    clips: ClipRow[];
    /** The one question about words for all clips together, when some have none. */
    words?: string;
}

/** The chain of `tools clips prepare`, with one line for each step. */
export async function prepareMany(
    source: string,
    { from, to, count }: { from?: number; to?: number; count?: number },
    eyes: Pick<Eyes, "say">
): Promise<Prepared> {
    const signal = within(PREPARE_MS);
    const before = new Set(clipRows().map((row) => row.id));
    let last = "";
    const run = await prepareClips(
        { source, count, fromSec: from, toSec: to },
        {
            deps: LIVE_PREPARE,
            gate: (_what, work) => work({ signal, progress: () => undefined }),
            onRun: ({ message, clip, clips }) => {
                const line = `${clip ? `clip ${clip} of ${clips}: ` : ""}${message ?? ""}`;

                if (message && line !== last) {
                    last = line;
                    eyes.say(line);
                }
            },
            signal,
        }
    );
    const rows = clipRows();
    const fresh = rows.filter((row) => !before.has(row.id));
    return {
        state: run.state,
        message: run.message,
        ready: run.ready,
        failed: run.failed,
        clips: fresh.length > 0 ? fresh : rows.filter((row) => !run.streamer || row.streamer === run.streamer),
        ...(run.words
            ? {
                  words: `${run.words.clips} clips have no words (${Math.round(run.words.soundSec)} s of sound). Ask the owner before anybody transcribes them; his yes is this command: ${run.words.command}`,
              }
            : {}),
    };
}
