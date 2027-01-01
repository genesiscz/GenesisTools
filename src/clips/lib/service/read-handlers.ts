import { RpcError } from "@genesiscz/utils/rpc/errors";
import { appGateKey } from "@genesiscz/utils/security/keyring/app-gate";
import { z } from "zod";
import { buildActivity } from "../activity";
import { askedBy, heldForLimit } from "../ai-uses";
import { readCandidates } from "../candidates";
import type { Actor } from "../decision";
import { wordsNote } from "../reader/moments";
import { planReading, type ReadMomentsInput, readMoments, wordsOfRecording } from "../reader/read-moments";
import { shareOfWords } from "../reader/track";
import { type FirstRequest, sendsOf } from "../titles";
import { openTitleDoor } from "../titles-door";
import { refusedByVault } from "../vault-refused";
import { claudeNow } from "../who";
import type { HandlerContext } from "./handlers";
import { streamName } from "./job-names";
import { isOpen } from "./job-store";
import type { JobQueue } from "./jobs";
import { type Changed, CLIPS_ERRORS, type Job } from "./protocol";

/** What reaches the network and the model; a test passes a fake. */
export interface ReadingDeps {
    words: typeof wordsOfRecording;
    run(input: Omit<ReadMomentsInput, "door"> & { by: Actor }): Promise<void>;
    /** Whose plan it uses, or why nobody's. */
    account: typeof claudeNow;
    /** A person pressed the key once more after his "no", so GenesisTools may open its window again. */
    askAgain(): void;
}

export const LIVE_READING: ReadingDeps = {
    words: wordsOfRecording,
    async run({ by, ...input }) {
        const { vodId, track, signal } = input;
        const door = (first: FirstRequest) => {
            const { inputTokens, outputTokens } = planReading(vodId, track);
            return openTitleDoor({
                use: "read",
                purpose: `It reads the words of "${streamName(vodId)}" and chooses the moments.`,
                sends: sendsOf(first),
                counted: inputTokens + outputTokens,
                ...askedBy(by, "the Clips window, page Recording"),
                signal,
            });
        };
        const { file } = await readMoments({ ...input, door });
        await buildActivity({ url: file.vod.url, signal });
    },
    account: claudeNow,
    askAgain: () => appGateKey.askAgain(),
};

const NOT_ALLOWED =
    "GenesisTools may not use your Claude account yet, so nothing was read. Try again, and allow it in its window.";

const readParams = z.object({ vodId: z.string() });

/** The method behind "Let Claude read it" on the page of a recording. */
export function readHandlers({
    jobs,
    changed,
    reading,
}: {
    jobs: JobQueue;
    changed: (change: Changed) => void;
    reading: ReadingDeps;
}) {
    jobs.handle("recording.read", readParams, async ({ vodId }, { signal, progress, by }) => {
        const track = await reading.words(vodId, { signal });

        if (track.from === null) {
            throw new Error(track.say);
        }

        progress(0, "Asking GenesisTools for your Claude account");

        try {
            await reading.run({ vodId, track, signal, onProgress: progress, by });
        } catch (error) {
            throw refusedByVault(error) ? new Error(NOT_ALLOWED, { cause: error }) : heldForLimit(error, by);
        }

        changed({ what: "recording", id: vodId });
        return { vodId };
    });
    const openJob = (vodId: string) =>
        jobs.saved().find((saved) => {
            return isOpen(saved) && saved.job.kind === "recording.read" && saved.job.target.vodId === vodId;
        })?.job ?? null;
    return {
        "recording.read": async (
            { vodId, confirmed }: { vodId: string; confirmed?: true },
            { signal, by }: HandlerContext
        ) => {
            if (!readCandidates(vodId)) {
                throw new RpcError(CLIPS_ERRORS.notFound, `No recording ${vodId}: open it first`);
            }

            const track = await reading.words(vodId, { signal });
            const durationSec = readCandidates(vodId)?.vod.durationSec ?? 0;
            const words = { ...wordsNote(track), share: track.from ? shareOfWords(track.lines, durationSec) : null };

            if (track.from === null) {
                return { words, plan: null, job: null };
            }

            const plan = { ...planReading(vodId, track), ...(await reading.account()) };

            if (!confirmed) {
                return { words, plan, job: openJob(vodId) };
            }

            reading.askAgain();
            const job: Job = jobs.add({
                kind: "recording.read",
                label: `Reading the words of ${streamName(vodId)}`,
                target: { vodId },
                params: { vodId },
                by: by(),
            });
            return { words, plan, job };
        },
    };
}
