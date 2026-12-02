import { readSessionBackward } from "@genesiscz/utils/agent-sessions/session-backward";
import type { NativeHistoryEntry } from "@genesiscz/utils/agent-sessions/types";
import { resolveTranscript } from "@genesiscz/utils/ai/transcripts/resolve";
import { isTurnProvider, LIVE_STALL_MS, readTurnState } from "@genesiscz/utils/ai/transcripts/turn-state";
import { logger } from "@genesiscz/utils/logger";
import type { ReadSession } from "./chat-reading";
import { decisionLine } from "./read";
import { type DecisionRecord, kindOf, readDecisions, settleUncertainDelivery } from "./store";

const log = logger.child({ component: "question/verify-delivery" });

/** An uncertain send is read back after this long: a receiver that got it has written its row by then. */
export const VERIFY_AFTER_MS = 30_000;
/** A busy session reads a message between tool calls; past this, no row with the answer means it never arrived. */
export const VERIFY_GIVE_UP_MS = 10 * 60_000;
/**
 * Older uncertain sends are left as they are: nobody waits on them now, and a late "not delivered" would raise a
 * notice about an answer from days ago.
 */
export const VERIFY_HORIZON_MS = 24 * 60 * 60_000;
/** The send ran before its record was written (a peer connect waits 5 s, a pane send up to 60 s). */
const SEND_LEAD_MS = 2 * 60_000;

export type UncertainVerdict = "delivered" | "not-delivered" | "pending";

export interface VerifiedDelivery {
    id: string;
    session: string;
    number: number;
    verdict: UncertainVerdict;
    /** One sentence the widget and the log show. */
    reason: string;
}

export interface SessionTranscript {
    kind: string;
    path: string;
}

/** What reading a session back needs; tests pass scripted ones. */
export interface VerifyEdges {
    transcriptOf: (session: string) => Promise<SessionTranscript | null>;
    read: ReadSession;
    /** True while the session's current turn runs, false when it ended, null when that cannot be read. */
    working: (transcript: SessionTranscript) => boolean | null;
}

const LIVE_EDGES: VerifyEdges = {
    async transcriptOf(session) {
        try {
            const found = await resolveTranscript(session);
            return { kind: found.provider, path: found.filePath };
        } catch (error) {
            log.debug({ session, error }, "no transcript to read an uncertain send back from");
            return null;
        }
    },
    read: readSessionBackward,
    working({ kind, path }) {
        if (!isTurnProvider(kind)) {
            return null;
        }

        const turn = readTurnState(kind, path, { stallTimeoutMs: LIVE_STALL_MS });
        return turn ? !turn.turnEnded : null;
    },
};

function flat(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

function timeOf(entry: NativeHistoryEntry): number {
    return entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
}

/**
 * What one uncertain send came to, from the entries its session wrote around it. A user entry that holds the
 * decision's answer line is the delivery. Without one, the send is still open while the session works (a busy Claude
 * reads a socket message between tool calls) and closed as not delivered once the session's turn has ended, it wrote
 * nothing since the send, or `VERIFY_GIVE_UP_MS` passed. An idle receiver that got the message would have started a
 * turn with it at once.
 */
export function uncertainVerdict({
    row,
    entries,
    working,
    now,
}: {
    row: DecisionRecord;
    entries: readonly NativeHistoryEntry[];
    working: boolean | null;
    now: number;
}): { verdict: UncertainVerdict; reason: string } {
    const at = Date.parse(row.delivery?.at ?? "");
    const age = now - at;
    if (!Number.isFinite(at) || age < VERIFY_AFTER_MS) {
        return { verdict: "pending", reason: "The send is too recent to read back." };
    }

    const answer = flat(decisionLine(row));
    const carrier = entries.find(
        (entry) => entry.role === "user" && timeOf(entry) >= at - SEND_LEAD_MS && flat(entry.text).includes(answer)
    );
    if (carrier) {
        return { verdict: "delivered", reason: "Found in the conversation." };
    }

    const wroteSince = entries.some((entry) => timeOf(entry) > at);
    const minutes = Math.round(age / 60_000);
    if (age < VERIFY_GIVE_UP_MS && (working === true || (working === null && wroteSince))) {
        return { verdict: "pending", reason: "The session is working; it may read the answer at its next step." };
    }

    return {
        verdict: "not-delivered",
        reason: wroteSince
            ? `Not delivered: no message in the conversation carries this answer ${minutes} min after the send. Send it again.`
            : `Not delivered: the session wrote nothing in the ${minutes} min since the send. Send it again.`,
    };
}

/**
 * Reads back every recent send of a decision answer that ended uncertain and settles it: delivered when its session's
 * transcript carries the answer, back to `answered` with the reason when it does not (`settleUncertainDelivery`).
 * A session whose transcript cannot be found stays uncertain. Returns the verdict of every send it read.
 */
export async function verifyUncertainDeliveries({
    file,
    events,
    now = Date.now(),
    edges = LIVE_EDGES,
}: {
    file: string;
    events: string;
    now?: number;
    edges?: VerifyEdges;
}): Promise<VerifiedDelivery[]> {
    const due = readDecisions(file).filter((row) => {
        const at = Date.parse(row.delivery?.at ?? "");
        return (
            kindOf(row) === "decision" &&
            row.state === "sent" &&
            row.delivery?.uncertain === true &&
            Number.isFinite(at) &&
            now - at >= VERIFY_AFTER_MS &&
            now - at <= VERIFY_HORIZON_MS
        );
    });
    if (due.length === 0) {
        return [];
    }

    const sessions = Map.groupBy(due, (row) => row.sessionId);
    const verified: VerifiedDelivery[] = [];
    for (const [session, rows] of sessions) {
        const transcript = await edges.transcriptOf(session);
        if (!transcript) {
            continue;
        }

        const from = Math.min(...rows.map((row) => Date.parse(row.delivery?.at ?? ""))) - SEND_LEAD_MS;
        const read = await edges.read({
            kind: transcript.kind,
            transcriptPath: transcript.path,
            until: (entry) => timeOf(entry) < from,
        });
        const working = edges.working(transcript);

        for (const row of rows) {
            const { verdict, reason } = uncertainVerdict({ row, entries: read.entries, working, now });
            const sentAt = row.delivery?.at;
            if (verdict !== "pending" && sentAt) {
                const settled = await settleUncertainDelivery({
                    file,
                    events,
                    id: row.id,
                    at: sentAt,
                    delivered: verdict === "delivered",
                    reason,
                });
                if (!settled) {
                    continue;
                }
            }

            verified.push({ id: row.id, session, number: row.number, verdict, reason });
        }
    }

    const settled = verified.filter((entry) => entry.verdict !== "pending");
    if (settled.length > 0) {
        log.info({ settled }, "uncertain decision sends read back from their conversations");
    }

    return verified;
}
