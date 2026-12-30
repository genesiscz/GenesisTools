import type { PromptPane } from "@genesiscz/utils/harness/parts";

const RULE = /^[─━]{10,}/;

/**
 * Claude Code's prompt as a pane shows it: the box between two rules whose first line starts with `❯`. `text` is
 * what stands in it, "" for an empty prompt; null when the screen shows no prompt (a dialog, a menu, the shell).
 * The screen is plain text: a long line that the terminal wrapped reads as two lines, and a suggestion the agent
 * shows in its prompt reads like typed text.
 */
export function claudePromptOf(screen: string): { text: string } | null {
    const lines = screen.split("\n").map((line) => line.trimEnd());

    for (let at = lines.length - 1; at > 0; at--) {
        if (!lines[at]?.startsWith("❯") || !RULE.test(lines[at - 1] ?? "")) {
            continue;
        }

        const end = lines.findIndex((line, index) => index > at && RULE.test(line));

        if (end === -1) {
            continue;
        }

        const text = lines
            .slice(at, end)
            .map((line, index) => (index === 0 ? line.replace(/^❯ ?/, "") : line.replace(/^ {1,2}/, "")))
            .join("\n")
            .trimEnd();

        // Leading spaces are part of a draft (an indented line of code); a prompt of blanks is empty.
        return { text: text.trim() === "" ? "" : text.replace(/^\n+/, "") };
    }

    return null;
}

/** One Ctrl+C empties a typed draft and Claude Code keeps running (checked in 2.1.337 on 2026-12-15). */
export const claudePrompt: PromptPane = {
    supported: true,
    read: claudePromptOf,
    clearKeys: ["ctrl+c"],
    pasteMark: /^\[Pasted text #\d+/,
};
