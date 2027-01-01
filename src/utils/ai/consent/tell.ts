/**
 * What a person is told after a tool used an AI account: one notification for a run, or one when every account it may
 * use is at its limit. A click opens the usage window at the tool.
 */
import { hubUsageCallsCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import type { NotificationEvent } from "@genesiscz/utils/notifications/types";
import { clockTime } from "./notice";
import type { AiUse, StoppedAccount } from "./types";

export interface UsedRun {
    accountNames: string[];
    /** null: the calls did not say what they were for, so nobody counted. */
    tokens: number | null;
    /** Set only when an account that costs money answered. */
    usd: number | null;
}

export interface UsedToday {
    runs: number;
    tokens: number;
}

function named(names: readonly string[]): string {
    return names.map((name) => `"${name}"`).join(" and ");
}

function event(use: AiUse, title: string, message: string): NotificationEvent {
    return {
        app: use.tool,
        // A newer one takes the place of the last one for the same work.
        id: `ai-use:${use.tool}:${use.use}`,
        title,
        message,
        only: ["system"],
        execute: hubUsageCallsCommand(use.tool),
    };
}

export function usedEvent(input: {
    use: AiUse;
    word: string;
    about: string;
    run: UsedRun;
    today: UsedToday;
}): NotificationEvent {
    const { use, word, about, run, today } = input;
    const amount = run.tokens === null ? "nobody counted the tokens" : `${run.tokens.toLocaleString("en-US")} tokens`;
    const money = run.usd === null ? "" : `, $${run.usd.toFixed(2)}`;
    const total = `Today: ${today.runs} ${today.runs === 1 ? "run" : "runs"}, ${today.tokens.toLocaleString("en-US")} tokens.`;
    return event(
        use,
        `${use.toolTitle} used your ${word} account`,
        `${named(run.accountNames)}: ${amount}${money}. ${about} ${total}`
    );
}

export function limitEvent(input: {
    use: AiUse;
    word: string;
    about: string;
    stopped: readonly (StoppedAccount & { name: string })[];
    now: Date;
}): NotificationEvent {
    const { use, word, about, stopped, now } = input;
    const lines = stopped.map((account) => {
        if (account.why === "plan") {
            return `The plan of "${account.name}" is expired.`;
        }

        if (account.why === "login") {
            return `"${account.name}" needs a new login.`;
        }

        return account.until
            ? `"${account.name}" is at its limit until ${clockTime(account.until, now)}.`
            : `"${account.name}" is at its limit, when it ends is not known.`;
    });
    return event(
        use,
        `${use.toolTitle} could not use your ${word} account`,
        `${lines.join(" ")} Not finished: ${about}`
    );
}
