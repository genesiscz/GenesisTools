import { withoutLetter } from "./option-labels";

/** Telegram refuses a message over 4096 characters. Each text here stays under this, to leave room for a title. */
export const TELEGRAM_DECISION_MAX = 4000;

/** The prompt keeps at least this much when many long options compete with it for the message. */
const PROMPT_FLOOR = 800;

const CUT_MARK = "… (the rest is in the hub)";

function clip(value: string, max: number, mark = "…"): string {
    if (value.length <= max) {
        return value;
    }

    // A mark longer than the room it has would itself pass `max`: the short one stands in for it.
    const end = mark.length <= max ? mark : "…".slice(0, Math.max(0, max));
    return `${value.slice(0, Math.max(0, max - end.length))}${end}`;
}

/** "a) text" per option; an option that already starts with its own letter ("a) text") does not get it twice. */
function lettered(options: readonly string[], max: number): string[] {
    return options.map((option, index) => {
        const letter = String.fromCharCode(97 + index);
        return `${letter}) ${clip(withoutLetter(option, letter), max)}`;
    });
}

/** The line that stands for the options no room was left for; their letter buttons still pick them. */
function moreOptions(count: number): string {
    return `… ${count} more ${count === 1 ? "option" : "options"} in the hub`;
}

/** As many whole option lines as fit `room`, then one line that counts the rest. */
function fitLines(lines: readonly string[], room: number): string[] {
    if (lines.join("\n").length <= room) {
        return [...lines];
    }

    const kept: string[] = [];
    let used = 0;

    for (const line of lines) {
        const after = moreOptions(lines.length - kept.length - 1).length;

        if (used + line.length + 1 + after > room) {
            break;
        }

        kept.push(line);
        used += line.length + 1;
    }

    const count = moreOptions(lines.length - kept.length);

    // Not even the count line fits: the options are left out, their letter buttons still pick them.
    return used + count.length > room ? kept : [...kept, count];
}

/**
 * One decision as Telegram text that never passes `max`. The head and the foot are always there, unless they alone
 * pass `max`: then the whole text is cut at the end. An option is cut only
 * when the options alone would leave the prompt less than `PROMPT_FLOOR`, and then every option gets the same share;
 * when even that share cannot hold them all (a hundred options), the options that fit are listed and one line counts
 * the rest. The prompt gets what is left and says where the rest is.
 */
export function fitDecisionText(
    {
        head,
        prompt,
        options,
        foot,
    }: { head: readonly string[]; prompt: string; options: readonly string[]; foot: readonly string[] },
    max = TELEGRAM_DECISION_MAX
): string {
    const block = (lines: readonly string[]) => lines.filter(Boolean).join("\n");
    const top = block(head);
    const bottom = block(foot);
    // Two blank lines around the prompt and one before the foot: at most 6 separator characters.
    const fixed = top.length + bottom.length + 6;
    const fullOptions = lettered(options, Number.POSITIVE_INFINITY);
    const optionRoom = Math.max(0, max - fixed - PROMPT_FLOOR);
    const shared =
        block(fullOptions).length <= optionRoom
            ? fullOptions
            : lettered(options, Math.max(40, Math.floor(optionRoom / Math.max(1, options.length)) - 4));
    // The options never give up the line that counts them while the message itself still has room for it.
    const countRoom = Math.min(moreOptions(options.length).length, Math.max(0, max - fixed));
    const optionLines = fitLines(shared, Math.max(optionRoom, countRoom));
    const middle = block(optionLines);
    const promptRoom = Math.max(0, max - fixed - middle.length);
    const body = clip(prompt.trim(), promptRoom, CUT_MARK);

    return clip([top, body, middle, bottom].filter(Boolean).join("\n\n"), max, CUT_MARK);
}
