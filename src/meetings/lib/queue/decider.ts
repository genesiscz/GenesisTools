import type { AgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { suggestCommand } from "@genesiscz/utils/cli";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { DecisionActor, MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { ListenAdapter } from "../listen-session";
import type { OpenedMeeting } from "../opened-meeting";
import { TOOL } from "../shared";
import type { QueueQuestion } from "./schema";

/** Who can answer the queue. A model gets its id here, and a row in the table of deciders, when one is built. */
export const DECIDER_IDS = ["human"] as const;
export type DeciderId = (typeof DECIDER_IDS)[number];

/** What a decider gets about the meeting whose questions it answers: its record, its sound and its lines. */
export interface DeciderMeeting {
    store: MeetingStore;
    meeting: MeetingRecord;
    opened: OpenedMeeting;
    settings: MeetingsConfig;
}

/**
 * One way to answer the queue: a person who hears each clip, or a model. The run of the queue (`answerQueue`) decides
 * which question comes next and saves each answer; the decider only answers.
 */
export interface QuestionDecider {
    readonly id: string;
    /**
     * Whose the answers are. `person`: they count as heard by the user, so the run refuses to start for an agent.
     * `agent`: each answer is saved as an agent's, which the user has yet to confirm, whoever started the run.
     */
    readonly authority: "person" | "agent";
    /** Answers the questions of one meeting. Asked once for each meeting of the run. */
    answers(context: DeciderMeeting): Promise<ListenAdapter>;
    /** The next question, before it is asked. Two questions in a row are often from two meetings. */
    present?(question: QueueQuestion, at: { position: number; total: number }): void;
}

/** The decider as the actor of its decisions. */
export function deciderActor(decider: Pick<QuestionDecider, "authority">, caller: DecisionActor): DecisionActor {
    if (decider.authority === "person") {
        return { kind: "listen" };
    }

    return caller.kind === "agent" ? caller : { kind: "agent", harness: "unknown", session: null };
}

/** Why this caller cannot answer through the decider, or undefined. `meeting`: a round of one meeting, not the queue. */
export function deciderRefusal(
    decider: Pick<QuestionDecider, "authority">,
    caller: DecisionActor,
    meeting?: string
): AgentInstructions | undefined {
    if (decider.authority !== "person" || caller.kind !== "agent") {
        return undefined;
    }

    const round = suggestCommand(TOOL, { replaceCommand: ["listen", meeting ?? "--queue"] });
    const read = meeting ? ["items", meeting, "--kind", "question"] : ["queue", "--json"];
    const answer = suggestCommand(TOOL, {
        replaceCommand: ["listen", meeting ?? "<meeting>", "--item", "<Q12>", "--answer", "<answer>"],
    });
    return {
        severity: "error",
        stop: true,
        text: `Only a person can say what they heard, so an agent cannot answer ${meeting ? "a listening round" : "the queue"}. Nothing was asked and nothing was saved. The user answers it in their own terminal: ${round}\nRead the questions with: ${suggestCommand(TOOL, { replaceCommand: read })}\nTo save an answer that the user gave you in chat: ${answer}`,
    };
}
