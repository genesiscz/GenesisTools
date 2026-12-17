import { createRequire } from "node:module";
import { isObject } from "@genesiscz/utils/object";
import chalk from "chalk";
import { marked, Renderer } from "marked";

// lazy: saves 49.8 ms cold import (tools ts imports lazy, 2026-09-16) — cli-highlight loads every highlight.js
// grammar, and `highlightCode` is sync (marked's renderer calls it), so this is a require, not an import
const esmRequire = createRequire(import.meta.url);
let highlighter: typeof import("cli-highlight") | undefined;

function cliHighlight(): typeof import("cli-highlight") {
    highlighter ??= esmRequire("cli-highlight") as typeof import("cli-highlight");
    return highlighter;
}

export function highlightCode(code: string, lang?: string): string {
    try {
        return cliHighlight().highlight(code, {
            language: lang,
            ignoreIllegals: true,
        });
    } catch {
        return code;
    }
}

function createTerminalRenderer(): Renderer {
    const renderer = new Renderer();

    renderer.code = ({ text, lang }) => {
        return `\n${highlightCode(text, lang)}\n`;
    };

    renderer.codespan = ({ text }) => {
        return chalk.dim(text);
    };

    renderer.strong = ({ tokens }) => {
        return chalk.bold(renderer.parser.parseInline(tokens));
    };

    renderer.em = ({ tokens }) => {
        return chalk.italic(renderer.parser.parseInline(tokens));
    };

    renderer.heading = ({ tokens }) => {
        return `${chalk.bold(renderer.parser.parseInline(tokens))}\n`;
    };

    renderer.link = ({ href }) => {
        return chalk.underline(href);
    };

    renderer.paragraph = ({ tokens }) => {
        return `${renderer.parser.parseInline(tokens)}\n`;
    };

    renderer.list = (token) => {
        let result = "";
        const start = token.start ?? 1;

        for (const [index, item] of token.items.entries()) {
            const bullet = token.ordered ? `${start + index}. ` : "- ";
            // An item holds block tokens (its text, a nested list): parseInline threw on the nested list, and the
            // whole reply then fell back to raw markdown. A nested list's lines are indented under the bullet.
            // A tight item's text renders with no newline, so each block is rendered alone and joined by one. A
            // `space` block between loose paragraphs stays a blank line, and a task's box stays on its text's line.
            const blocks: string[] = [];
            let box = "";

            item.tokens.forEach((block) => {
                const type = isObject(block) && typeof block.type === "string" ? block.type : "";
                if (type === "checkbox") {
                    box = renderer.parser.parse([block]);
                    return;
                }

                if (type === "space") {
                    blocks.push("");
                    return;
                }

                const rendered = renderer.parser.parse([block]).trimEnd();
                if (rendered || box) {
                    blocks.push(`${box}${rendered}`);
                    box = "";
                }
            });

            const [first = "", ...rest] = blocks.join("\n").split("\n");
            result += `${bullet}${first}\n`;

            for (const line of rest) {
                result += line.trim() ? `${" ".repeat(bullet.length)}${line}\n` : "\n";
            }
        }

        return result;
    };

    renderer.listitem = (item) => {
        return renderer.parser.parseInline(item.tokens);
    };

    renderer.blockquote = ({ tokens }) => {
        const inner = renderer.parser.parse(tokens);
        const lines = inner.split("\n");
        return `${lines.map((l) => `  ${chalk.dim("│")} ${l}`).join("\n")}\n`;
    };

    renderer.hr = () => `${"─".repeat(40)}\n`;

    renderer.br = () => "\n";

    renderer.html = ({ text }) => text;

    renderer.table = (token) => {
        const headerCells = token.header.map((cell) => chalk.bold(renderer.parser.parseInline(cell.tokens)));
        let result = `${headerCells.join("  ")}\n`;

        for (const row of token.rows) {
            const cells = row.map((cell) => renderer.parser.parseInline(cell.tokens));
            result += `${cells.join("  ")}\n`;
        }

        return result;
    };

    renderer.checkbox = ({ checked }) => (checked ? "[x] " : "[ ] ");

    renderer.del = ({ tokens }) => {
        return chalk.strikethrough(renderer.parser.parseInline(tokens));
    };

    renderer.image = ({ href }) => chalk.underline(href);

    renderer.text = (token) => {
        if (token && typeof token === "object" && "tokens" in token && token.tokens) {
            return renderer.parser.parseInline(token.tokens);
        }

        return typeof token === "object" && token !== null ? token.text : String(token ?? "");
    };

    renderer.space = () => "\n";

    renderer.def = () => "";

    return renderer;
}

const terminalRenderer = createTerminalRenderer();

export function renderMarkdown(text: string): string {
    try {
        const result = marked(text, { renderer: terminalRenderer }) as string;
        return result.replace(/\n{3,}/g, "\n\n").trimEnd();
    } catch {
        return text.trimEnd();
    }
}
