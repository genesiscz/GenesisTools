import { randomBytes } from "node:crypto";
import { agentHere } from "@genesiscz/utils/cli/person";
import { gt } from "@genesiscz/utils/genesis-tools";
import { createRequestJournal } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import type { NoticeInput, RequestOutcome } from "@genesiscz/utils/genesis-tools/areas/person/request";
import * as p from "@genesiscz/utils/prompts/p";
import { type PersonConsent, personConsent } from "./consent";
import { allowSend, type SendQuestion } from "./sends";
import type { ConsentKind } from "./types";

/**
 * Asks the yes of `sends.ts` from a command: a person at a terminal answers there, and everybody else gets the window of
 * the app, which only a person can answer.
 */

/** The window counts this down, and the command waits as long. */
const ASK_TIMEOUT_MS = 175_000;

export interface SendAskDeps {
    agent(): string | null;
    interactive(): boolean;
    confirm(message: string): Promise<boolean>;
    window(notice: NoticeInput): Promise<RequestOutcome>;
}

const LIVE: SendAskDeps = {
    agent: () => agentHere(),
    interactive: () => Boolean(process.stdin.isTTY),
    confirm: async (message) => (await p.confirm({ message, initialValue: false, cancel: "back" })) === true,
    window: async (notice) => {
        const posted = await gt.person.ask(notice, { timeoutMs: ASK_TIMEOUT_MS });

        if (posted.status !== "ran") {
            const reason = posted.skipped.map((skip) => skip.reason).join("; ");
            return { id: notice.id, status: "unreachable", reason };
        }

        // An agent's call comes back at once, with the window in another program.
        return posted.value.status === "pending"
            ? createRequestJournal().wait(notice.id, ASK_TIMEOUT_MS)
            : posted.value;
    },
};

/** One question for one recording, site and account: a second call waits for the window that is open already. */
function requestId({ subject, id, site, accountId }: SendQuestion): string {
    const prefix = `voice-send:${subject}:${id}:${site}:${accountId}:`.replace(/[^a-zA-Z0-9:._-]/g, "-");
    const open = createRequestJournal()
        .pending()
        .find((view) => view.id.startsWith(prefix));
    return open?.id ?? `${prefix}${randomBytes(4).toString("hex")}`;
}

export const sendNotice = (question: SendQuestion, id: string): NoticeInput => ({
    kind: "notice",
    id,
    title: question.title,
    reason: question.text,
    buttons: { confirm: question.confirm, decline: question.decline },
});

const AGAIN = "Run the command again to be asked once more.";

function whyNot(status: RequestOutcome["status"]): string {
    if (status === "declined") {
        return `You chose to keep it here, so nothing was sent. ${AGAIN}`;
    }

    if (status === "unreachable") {
        return "The question could not be shown, so nothing was sent. Open the GenesisTools app, or run the command in a terminal of your own.";
    }

    return `Nobody answered the question, so nothing was sent. ${AGAIN}`;
}

export type SendAnswer = { ok: true; consent: PersonConsent } | { ok: false; why: string };

/** With a yes it is stored before this answers. Without one nothing is stored. */
export async function askToSend(
    question: SendQuestion,
    {
        kind = "own-voice",
        deps: given = {},
        say = () => {},
    }: { kind?: ConsentKind; deps?: Partial<SendAskDeps>; say?(line: string): void } = {}
): Promise<SendAnswer> {
    const deps = { ...LIVE, ...given };

    if (deps.agent() === null && deps.interactive()) {
        if (!(await deps.confirm(`${question.text} ${question.title}`))) {
            return { ok: false, why: `Nothing was sent. ${AGAIN}` };
        }
    } else {
        say(`Waiting for your answer in the window: ${question.title}`);
        const outcome = await deps.window(sendNotice(question, requestId(question)));

        if (outcome.status !== "done") {
            return { ok: false, why: whyNot(outcome.status) };
        }
    }

    // A person answered: at this terminal, or in the window that no agent can press.
    const consent = personConsent({ kind, sendsTo: question.site, agent: null });
    allowSend(question, consent);
    return { ok: true, consent };
}
