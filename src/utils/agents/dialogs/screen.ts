import { createHash } from "node:crypto";

/** A select dialog read off a terminal screen: what it asks and its numbered options, top to bottom. */
export interface ScreenDialog {
    /** The line under the dialog's rule ("Read outside the working directories"); null when the screen shows none. */
    title: string | null;
    /** The lines between the title and the question: the call the dialog is about, an explanation. */
    body: string;
    /** The line right above the options ("Allow this read outside the working directories?"). */
    question: string;
    options: string[];
    /** The 0-based option the cursor is on, when the screen marks one. */
    selected: number | null;
    /**
     * A short hash of the title, the body, the question and the options (not the cursor): an answer names it, so a
     * press never lands in another dialog, nor in the same question about another call.
     */
    fingerprint: string;
}

const OPTION = /^\s*(?:[❯›>▶]\s*)?(\d)\.\s+(\S.*)$/;
const CURSOR = /^\s*[❯›>▶]/;
/** The solid rule that opens a dialog; a dashed one (`╌`) only separates its parts. */
const TOP_RULE = /^\s*[─━═]{12,}\s*$/;
const RULE = /^\s*[─━═╌┄-]{12,}\s*$/;
const FOOTER = /^\s*(Esc to|Enter to|Tab to|ctrl\+|↑|↓|Press )/i;
/** A line that comes after a dialog is gone: a prompt, a reply bullet, or a newer numbered list. */
const LATER_CONTENT = /^\s*(?:[>❯›●⏺]|\d\.\s)/;

/**
 * The select dialog at the bottom of a terminal screen, or null when the screen ends on none. Claude Code draws every
 * permission, plan and question dialog this way (checked on 2.1.337, 2026-12-10): a solid rule, a title, dashed rules
 * around the call, an explanation, a question line, then options `1.` to `9.` with `❯` before the selected one, and a key-hint footer.
 * An option wrapped over several lines is joined. Fewer than two options is not a dialog.
 */
export function parseScreenDialog(screen: string): ScreenDialog | null {
    const lines = screen.split(/\r?\n/).map((line) => line.trimEnd());
    let first = -1;

    for (let index = lines.length - 1; index >= 0; index--) {
        const match = OPTION.exec(lines[index] ?? "");
        if (match?.[1] === "1") {
            first = index;
            break;
        }
    }

    if (first < 0) {
        return null;
    }

    const options: string[] = [];
    let selected: number | null = null;
    let end = lines.length;

    for (let index = first; index < lines.length; index++) {
        const line = lines[index] ?? "";
        const match = OPTION.exec(line);

        if (match && Number(match[1]) === options.length + 1) {
            if (CURSOR.test(line)) {
                selected = options.length;
            }

            options.push((match[2] ?? "").trim());
            continue;
        }

        if (!line.trim() || FOOTER.test(line) || RULE.test(line)) {
            end = index;
            break;
        }

        const last = options.length - 1;
        options[last] = `${options[last]} ${line.trim()}`;
    }

    // A dialog ends on its key hints; a numbered list in a reply is followed by more text or the prompt. A line under
    // the hints (a wrapped hint, a status line) is allowed, but a prompt, a reply or a rule means the dialog is gone.
    const below = lines.slice(end).filter((line) => line.trim());
    const [after] = below;
    if (
        options.length < 2 ||
        !after ||
        !FOOTER.test(after) ||
        below.some((line) => RULE.test(line) || LATER_CONTENT.test(line))
    ) {
        return null;
    }

    let questionAt = first - 1;
    while (questionAt >= 0 && !lines[questionAt]?.trim()) {
        questionAt--;
    }

    const question = lines[questionAt]?.trim() ?? "";
    let ruleAt = questionAt - 1;
    while (ruleAt >= 0 && !TOP_RULE.test(lines[ruleAt] ?? "")) {
        ruleAt--;
    }

    // Without its top rule the read window cut the call off (a call taller than the window): a fingerprint of the
    // question and options alone would match the same question about another call, so nothing is parsed.
    if (ruleAt < 0) {
        return null;
    }

    const above = lines.slice(ruleAt + 1, Math.max(ruleAt + 1, questionAt));
    const titleAt = above.findIndex((line) => line.trim() && !RULE.test(line));
    const title = titleAt >= 0 ? (above[titleAt]?.trim() ?? null) : null;
    const body = (titleAt >= 0 ? above.slice(titleAt + 1) : above)
        .filter((line) => !RULE.test(line))
        .map((line) => line.trim())
        .join("\n")
        .trim();
    const fingerprint = createHash("sha1")
        .update([title ?? "", body, question, ...options].join("\n"))
        .digest("hex")
        .slice(0, 12);

    return { title, body, question, options, selected, fingerprint };
}
