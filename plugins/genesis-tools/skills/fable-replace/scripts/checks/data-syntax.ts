/**
 * fable-replace: does a data file still parse? Answers for ONE content; the engine compares before
 * and after, so a file that was already broken is its business, not this one's.
 */

import * as path from "node:path";
import { scanComments } from "../comments";
import { parseJson } from "../json";
import { parseJsonc } from "../move-imports-shared";

/** Files that are written as JSON with comments and trailing commas. */
const isJsonc = (file: string): boolean => {
    const name = path.basename(file);
    return (
        name.endsWith(".jsonc") ||
        name === "biome.json" ||
        /^tsconfig.*\.json$/.test(name) ||
        path.basename(path.dirname(file)) === ".vscode"
    );
};

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const jsonError = (file: string, content: string): string | null => {
    try {
        if (!isJsonc(file)) {
            parseJson(content);
            return null;
        }

        // parseJsonc drops an unterminated block comment with everything after it, which would pass it.
        const open = scanComments(content).find((span) => span.type === "block" && !span.text.endsWith("*/"));
        if (open !== undefined) {
            return `${file}:${open.line}: a block comment is never closed`;
        }

        parseJsonc(content);
        return null;
    } catch (error) {
        return `${file}: ${reason(error)}`;
    }
};

const yamlError = (file: string, content: string): string | null => {
    // A Bun without a YAML parser cannot judge: no answer, the caller compares nothing.
    if (typeof Bun === "undefined" || Bun.YAML?.parse === undefined) {
        return null;
    }

    try {
        Bun.YAML.parse(content);
        return null;
    } catch (error) {
        return `${file}: ${reason(error)}`;
    }
};

const tomlError = (file: string, content: string): string | null => {
    // A Bun without a TOML parser cannot judge: no answer, the caller compares nothing.
    if (typeof Bun === "undefined" || Bun.TOML?.parse === undefined) {
        return null;
    }

    try {
        Bun.TOML.parse(content);
        return null;
    } catch (error) {
        return `${file}: ${reason(error)}`;
    }
};

/** Only the structure: braces, strings and comments. */
const cssError = (file: string, content: string): string | null => {
    let line = 1;
    let index = 0;
    const open: number[] = [];
    const at = (message: string, where = line): string => `${file}:${where}: ${message}`;

    while (index < content.length) {
        const char = content[index];
        if (char === "\n") {
            line++;
            index++;
        } else if (char === "\\") {
            line += content[index + 1] === "\n" ? 1 : 0;
            index += 2;
        } else if (char === "/" && content[index + 1] === "*") {
            const end = content.indexOf("*/", index + 2);
            if (end === -1) {
                return at("a comment is never closed");
            }

            line += content.slice(index, end).split("\n").length - 1;
            index = end + 2;
        } else if (char === '"' || char === "'") {
            const start = line;
            index++;
            while (index < content.length && content[index] !== char) {
                if (content[index] === "\n") {
                    return at("a string is never closed", start);
                }

                if (content[index] === "\\") {
                    // A backslash before a line end continues the string; CRLF counts as one line end.
                    const skip = content.startsWith("\r\n", index + 1) ? 3 : 2;
                    line += content.slice(index, index + skip).includes("\n") ? 1 : 0;
                    index += skip;
                } else {
                    index++;
                }
            }

            if (index >= content.length) {
                return at("a string is never closed", start);
            }

            index++;
        } else if (/^url\(\s*[^"'\s)]/i.test(content.slice(index, index + 32))) {
            // An unquoted url() may hold braces and quotes.
            const end = content.indexOf(")", index);
            if (end === -1) {
                return at("url( is never closed");
            }

            index = end + 1;
        } else {
            if (char === "{") {
                open.push(line);
            } else if (char === "}" && open.pop() === undefined) {
                return at("a } has no {");
            }

            index++;
        }
    }

    const unclosed = open.pop();
    return unclosed === undefined ? null : at("a { is never closed", unclosed);
};

/** The parser's complaint about `content` as `file`, or null when it parses or is no data file. */
export const dataSyntaxError = (file: string, content: string): string | null => {
    const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
    switch (path.extname(file).toLowerCase()) {
        case ".json":
        case ".jsonc":
            return jsonError(file, text);
        case ".yaml":
        case ".yml":
            return yamlError(file, text);
        case ".toml":
            return tomlError(file, text);
        case ".css":
            return cssError(file, text);
        default:
            return null;
    }
};
