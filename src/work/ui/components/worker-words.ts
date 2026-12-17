/**
 * A person or a session as plain words, for the places the worker name component cannot go: a notice, a history
 * line, a tooltip. It reads the one text form of the worker face (`faceWords`): a session by its title with its
 * short id after it ("Fix the login (3f4e9da4)"), or by the face's own words when nobody titled it; the owner and a
 * typed name read as they are. The whole id stays with the worker name component's copy control.
 */

import { faceWords, type WorkerStampLike, workerFace } from "@app/work/ui/components/worker-face";
import type { SessionRow } from "@genesiscz/utils/work/sessions";

export function workerWords(who: string | WorkerStampLike, sessions: readonly SessionRow[] | null | undefined): string {
    return faceWords(workerFace(who, sessions));
}
