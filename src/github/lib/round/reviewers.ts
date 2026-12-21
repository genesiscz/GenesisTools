/**
 * Who reviews a PR, in ONE table: the login, how its threads are answered, and what a summary calls it.
 * A login the table does not know is never dropped: its account type makes it a generic bot or a person.
 */
export interface Reviewer {
    /** The GitHub login without "[bot]", lower case. */
    login: string;
    kind: "bot" | "person";
    /** What a summary calls it. */
    label: string;
    /** Other names a reply file uses. */
    aliases: readonly string[];
    /**
     * "by-severity" spares a bot's metered chat budget (silent unless the finding needs an answer),
     * "held" waits for the final phase, "at-once" is for a person, who is waiting.
     */
    replies: "by-severity" | "held" | "at-once";
    /** An @mention of this login in a comment is a chat message the bot bills, so posted text names it by label. */
    billedMention?: boolean;
}

const bot = (login: string, over: Partial<Reviewer> = {}): Reviewer => ({
    login,
    kind: "bot",
    label: login,
    aliases: [],
    replies: "held",
    ...over,
});

const KNOWN: readonly Reviewer[] = [
    bot("coderabbitai", { label: "CR", aliases: ["coderabbit", "cr"], replies: "by-severity", billedMention: true }),
    bot("eve-bot-lovinka", { label: "eve", aliases: ["eve"] }),
    bot("gemini-code-assist", { aliases: ["gemini"] }),
    bot("copilot-pull-request-reviewer", { aliases: ["copilot"] }),
];

/** The table row of a login or a reply file's reviewer name. `accountType` is GitHub's: "Bot" or "User". */
export function reviewerOf(name: string, accountType?: string): Reviewer {
    const login = name
        .trim()
        .toLowerCase()
        .replace(/^@/, "")
        .replace(/\[bot\]$/, "");
    const known =
        accountType === "User" ? undefined : KNOWN.find((row) => row.login === login || row.aliases.includes(login));

    if (known) {
        return known;
    }

    const isBot = accountType ? accountType === "Bot" : /\[bot\]$/i.test(name.trim());
    return isBot ? bot(login) : { login, kind: "person", label: name.trim(), aliases: [], replies: "at-once" };
}

/** Text for GitHub, without any mention that spends a reviewer's chat budget. */
export function withoutBilledMentions(text: string): string {
    return KNOWN.filter((row) => row.billedMention).reduce(
        (result, row) => result.replace(new RegExp(`@${row.login}\\b`, "gi"), row.label),
        text
    );
}
