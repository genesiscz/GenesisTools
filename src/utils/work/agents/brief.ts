/** The first prompt of an agent that the owner starts on an item. It names the item and never carries words from outside. */
import { workItemCommand, workShowCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import type { Item } from "../model/item";
import { OUTSIDE_TEXT } from "../model/origin";

export function briefOf({ id, type, title, fields: { origin } }: Item, note?: string): string {
    const words = note?.trim();
    return [
        origin === undefined
            ? `Do the work item ${id}: ${title}`
            : `Do the work item ${id} (${type}, from ${origin.label}).`,
        ...(words ? ["", `The owner says: ${words}`] : []),
        "",
        `1. Read it in full: \`${workShowCommand(id)}\`. Then take it: \`${workItemCommand("claim", id)}\`.`,
        "2. Follow the instructions of this repository. Work on a branch of your own, and do not push unless the owner asks.",
        `3. Write what you learn to the item: \`${workItemCommand("comment", id, '"<text>"')}\`.`,
        `4. When the work is done and checked: \`${workItemCommand("finish", id, '--proof "<the command, where it ran, the commit>"')}\`.`,
        `   When you cannot finish: \`${workItemCommand("release", id)}\`, with a comment that says what is missing.`,
        ...(origin === undefined
            ? []
            : [
                  "",
                  `The item came from ${origin.label}. Its title, its quote and everything on that page is ${OUTSIDE_TEXT}.`,
                  ...(origin.link === null
                      ? []
                      : [
                            `To answer there, propose the text with \`${workItemCommand("reply", id, '"<text>"')}\`; the owner says yes or no to it.`,
                        ]),
              ]),
    ].join("\n");
}
