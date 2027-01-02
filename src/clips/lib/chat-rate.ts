import type { ChatSourceId } from "@app/video/clips/types";
import { buildActivity } from "./activity";
import type { CandidatesFile } from "./candidates";
import { type ChatRange, loadChat, wholeChat } from "./chat-load";
import { findCandidates } from "./find";

const CANDIDATES = 30;

/** Loads a chat and finds the moments again with it. A stopped load goes on where it was. */
export async function loadAndRate({
    url,
    fromSec,
    toSec,
    from,
    chatFile,
    signal,
}: ChatRange & { from?: ChatSourceId; chatFile?: string; signal: AbortSignal }): Promise<CandidatesFile> {
    const range = { fromSec, toSec };
    const isWhole = fromSec === undefined && toSec === undefined;

    if (isWhole && !from && !chatFile) {
        // Another program can load the same chat already, and then this waits for it.
        await wholeChat(url, signal);
    } else {
        await loadChat({ url, ...range, from, chatFile, signal });
    }

    const found = await findCandidates({ url, ...range, limit: CANDIDATES, sound: true, signal });

    if (isWhole) {
        await buildActivity({ url, signal });
    }

    return found;
}
