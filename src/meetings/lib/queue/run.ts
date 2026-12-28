import { AgentInstructionsError } from "@genesiscz/utils/ai/agent-instructions";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import { MeetingsConflictError } from "@genesiscz/utils/meetings/conflict";
import type { DecisionActor, MeetingStore } from "@genesiscz/utils/meetings/record";
import { callerActor } from "../decision-journal";
import { endAnswerWait } from "../engine-jobs/request";
import { meetingRound, runRound } from "../listen-round";
import type { ListenAdapter, RoundDecisions, SessionNote } from "../listen-session";
import { OpenedMeeting } from "../opened-meeting";
import { openQuestions } from "../questions";
import { type MeetingsClient, openMeetingsClient } from "../service/client";
import { type DeciderMeeting, deciderActor, deciderRefusal, type QuestionDecider } from "./decider";
import type { QueueQuestion } from "./schema";
import { questionQueue } from "./source";

type Ended = Extract<SessionNote, { kind: "ended" }>;

/** An asked question of the run, with the journal tokens of its decisions that still stand, the oldest first. */
interface Asked {
    index: number;
    tokens: string[];
    decided: number;
    skipped: number;
    /** Its undo was refused, because someone decided it again since: "back" goes past it. */
    kept?: true;
}

const undoable = ({ tokens, kept }: Asked) => tokens.length > 0 && !kept;

export interface QueueRunResult {
    /** `stopped`: the decider left before the last question of the run. */
    reason: "done" | "stopped";
    decided: number;
    skipped: number;
    /** The meetings where a decision of the run stands. */
    meetings: string[];
    /** How many questions wait in the queue after the run. */
    open: number;
}

/**
 * Asks the questions of the queue in its order and saves each answer in its own meeting, as `listen` of that meeting
 * does: through the Meetings service, with a journal entry that `reopen` undoes.
 *
 * The order is read once, at the start. A question that got its answer meanwhile, also from an answer of this run, is
 * passed over. "Back" on a question undoes the one before it, in whichever meeting that was.
 */
export async function answerQueue(options: {
    store: MeetingStore;
    settings: MeetingsConfig;
    decider: QuestionDecider;
    /** How many questions this run asks at most: a round's cap by default. */
    limit?: number;
    project?: string;
    applyAbove?: number;
    reason?: string;
    askKnown?: boolean;
    caller?: DecisionActor;
    /** The service that runs, or its handlers in this process, by default. */
    client?: MeetingsClient;
    endWait?: (meeting: string) => Promise<void>;
}): Promise<QueueRunResult> {
    const { store, settings, decider, project, applyAbove } = options;
    const caller = options.caller ?? callerActor();
    const refusal = deciderRefusal(decider, caller);

    if (refusal) {
        throw new AgentInstructionsError(refusal);
    }

    const read = (limit?: number) => questionQueue({ store, applyAbove, project, limit });
    const { questions } = await read(options.limit ?? settings.global.playback.listen.roundCap);
    // The role is what the service records as the decider: an agent's decider never opens a person's connection.
    const client =
        options.client ?? (await openMeetingsClient({ role: decider.authority === "person" ? "listen" : "agent" }));
    const run = new QueueRun({ ...options, questions, client, actor: deciderActor(decider, caller) });

    try {
        const reason = await run.run();
        const meetings = run.meetings();
        await Promise.all(meetings.map((meeting) => (options.endWait ?? endAnswerWait)(meeting)));
        return { reason, ...run.counts(), meetings, open: (await read(0)).total.questions };
    } finally {
        if (!options.client) {
            client.close();
        }
    }
}

class QueueRun {
    private readonly asked: Asked[] = [];
    private readonly opened = new Map<string, Promise<{ context: DeciderMeeting; adapter: ListenAdapter }>>();

    constructor(
        private readonly options: {
            store: MeetingStore;
            settings: MeetingsConfig;
            decider: QuestionDecider;
            questions: readonly QueueQuestion[];
            client: MeetingsClient;
            actor: DecisionActor;
            applyAbove?: number;
            reason?: string;
            askKnown?: boolean;
        }
    ) {}

    counts(): Pick<QueueRunResult, "decided" | "skipped"> {
        const sum = (of: (one: Asked) => number) => this.asked.reduce((total, one) => total + of(one), 0);
        return { decided: sum((one) => one.decided), skipped: sum((one) => one.skipped) };
    }

    meetings(): string[] {
        const { questions } = this.options;
        return [
            ...new Set(this.asked.filter(({ tokens }) => tokens.length).map(({ index }) => questions[index]!.meeting)),
        ];
    }

    async run(): Promise<QueueRunResult["reason"]> {
        const { questions, store } = this.options;
        let index = 0;

        while (index < questions.length) {
            const question = questions[index]!;
            const record = store.read(question.meeting);

            if (!record || !openQuestions(record).some(({ id }) => id === question.question)) {
                index += 1;
                continue;
            }

            const next = await this.ask(question, index);

            if (next === "stopped") {
                return "stopped";
            }

            index = next === "back" ? await this.undoLast(index) : index + 1;
        }

        return "done";
    }

    private open(meeting: string): Promise<{ context: DeciderMeeting; adapter: ListenAdapter }> {
        const { store, settings, decider } = this.options;
        let found = this.opened.get(meeting);

        if (!found) {
            const record = store.read(meeting)!;
            const context = { store, settings, meeting: record, opened: OpenedMeeting.of(store, record) };
            found = decider.answers(context).then((adapter) => ({ context, adapter }));
            this.opened.set(meeting, found);
        }

        return found;
    }

    /** One question as a round of its meeting, so a split's parts and their undo work as in `listen`. */
    private async ask(question: QueueQuestion, index: number): Promise<"next" | "back" | "stopped"> {
        const { client, decider, questions, actor, applyAbove, reason, askKnown, settings, store } = this.options;
        const at = { position: index + 1, total: questions.length };
        const { context, adapter } = await this.open(question.meeting);
        const asked: Asked = { index, tokens: [], decided: 0, skipped: 0 };
        const decisions: RoundDecisions = {
            apply: async (request) => {
                const decided = await client.call("decision.apply", request);

                if (decided.entry) {
                    asked.tokens.push(decided.entry.token);
                }

                return decided;
            },
            revert: async (request) => {
                const decided = await client.call("decision.revert", request);
                asked.tokens = asked.tokens.filter((token) => token !== request.token);
                return decided;
            },
        };
        let back = false;
        const ended = (note: Ended): void => {
            asked.decided = note.decided;
            asked.skipped = note.skipped;
        };
        decider.present?.(question, at);
        const session = meetingRound({
            store,
            settings,
            opened: context.opened,
            meeting: store.read(question.meeting) ?? context.meeting,
            only: question.question,
            budget: 1,
            applyAbove,
            actor,
            askKnown,
            ...(reason ? { reason } : {}),
            decisions,
            adapter: {
                ask: (one) => adapter.ask({ ...one, ...at }),
                confirmLeave: async () => {
                    back = this.asked.some(undoable);
                    return back || (await adapter.confirmLeave());
                },
                ...(adapter.settle ? { settle: (check) => adapter.settle!(check) } : {}),
                // The end of one question is no end for the person: the run says once what it did.
                note: (note) => (note.kind === "ended" ? ended(note) : adapter.note(note)),
            },
        });
        // Counted from the start, so an answer before a "stop" inside a split is not lost.
        this.asked.push(asked);
        const left = await runRound(session);

        if (back) {
            this.asked.pop();
            return "back";
        }

        return left === "stopped" ? "stopped" : "next";
    }

    /** Undoes the last question that has a decision. Returns where the run goes on. */
    private async undoLast(from: number): Promise<number> {
        const { client, questions, reason } = this.options;
        const last = this.asked.findLast(undoable)!;
        const question = questions[last.index]!;
        const { adapter } = await this.open(question.meeting);

        try {
            for (const token of last.tokens.toReversed()) {
                await client.call("decision.revert", {
                    meeting: question.meeting,
                    token,
                    ...(reason ? { reason } : {}),
                });
            }
        } catch (error) {
            if (!(error instanceof MeetingsConflictError)) {
                throw error;
            }

            last.kept = true;
            await adapter.note({ kind: "not-undone", label: question.label, reason: error.message });
            return from;
        }

        // A later answer whose undo was refused still stands, so it stays in the run's counts and meetings.
        const at = this.asked.indexOf(last);
        this.asked.splice(at, this.asked.length - at, ...this.asked.slice(at).filter(({ kept }) => kept));
        await adapter.note({ kind: "undone", label: question.label });
        return last.index;
    }
}
