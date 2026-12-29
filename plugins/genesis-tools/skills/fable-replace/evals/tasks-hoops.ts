/**
 * Harder tasks: the ways an edit by name, a refusal and a large batch can go wrong. They ask what the twenty others do not:
 * does an agent lose the change of somebody else, does it know what a part of a function is, and does one wrong quote cost
 * it the whole batch again?
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
    CHECK,
    change,
    differing,
    type EvalTask,
    outputFaults,
    put,
    read,
    recordExpected,
    start,
    stray,
    tight,
} from "./kit";

const ROW = "export interface Row {\n    name: string;\n    total: number;\n    open: boolean;\n}\n";

/** Functions nobody asks about, so the file is too long to be read for nothing. */
const filler = (from: number, count: number): string =>
    Array.from({ length: count }, (_, index) => {
        const n = from + index;
        return [
            `/** Figure ${n} of the monthly sheet. */`,
            `export function figure${n}(rows: Row[]): number {`,
            `    const picked = rows.filter((row) => row.total > ${n});`,
            "    let sum = 0;",
            "    for (const row of picked) {",
            `        sum += row.total * ${n};`,
            "    }",
            "",
            "    return sum;",
            "}",
            "",
        ].join("\n");
    }).join("\n");

const CLOSE_HEAD = [
    'import { audit } from "./audit";',
    "",
    ROW,
    "/** Opens the day. Every row is counted once. */",
    "export function openDay(rows: Row[]): number {",
    '    audit("openDay", rows.length);',
    "    return rows.length;",
    "}",
    "",
    "/** Closes the day: how many rows are open, and what they are worth. */",
    "export function closeDay(rows: Row[]): string {",
    "",
].join("\n");
const CLOSE_OLD = [
    "    const open = rows.filter((row) => row.open);",
    "    let total = 0;",
    "    for (const row of open) {",
    "        total += row.total;",
    "    }",
    "",
    "    return `${open.length}:${total}`;",
].join("\n");
const CLOSE_NEW = [
    "    const open = rows.filter((row) => row.open);",
    "    const total = open.reduce((sum, row) => sum + row.total, 0);",
    "    return `${open.length} open, worth ${total}`;",
].join("\n");
const AUDIT_LINE = '    audit("closeDay", rows.length);\n';
const closeFile = (body: string): string => `${CLOSE_HEAD}${body}\n}\n\n${filler(1, 12)}`;

/** Runs after each tool call of the agent, and changes the function once the agent has seen its text. */
const OTHER_AGENT = [
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    "",
    'const seen = JSON.stringify(JSON.parse(readFileSync(0, "utf8")).tool_response ?? "");',
    'if (seen.includes("let total = 0;") && !existsSync(".git/eval-raced")) {',
    '    const text = readFileSync("src/day.ts", "utf8");',
    `    writeFileSync("src/day.ts", text.replace("    const open = rows", () => ${JSON.stringify(`${AUDIT_LINE}    const open = rows`)}));`,
    '    writeFileSync(".git/eval-raced", "yes");',
    "}",
    "",
].join("\n");

const race: EvalTask = {
    id: "race",
    prompt: [
        "In this TypeScript repository, replace the body of closeDay (src/day.ts) by the one below. Its signature and its doc",
        "comment stay. Another agent works in the same repository right now, and what it adds has to stay too.",
        `\n\`\`\`ts\n${CLOSE_NEW}\n\`\`\`\n`,
        CHECK,
    ].join(" "),
    settings: () => ({
        hooks: { PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "bun .git/other-agent.ts" }] }] },
    }),
    setup(dir) {
        start(dir, {
            "src/audit.ts":
                'export const log: string[] = [];\n\nexport const audit = (what: string, count: number): void => {\n    log.push(what + " " + count);\n};\n',
            "src/day.ts": closeFile(CLOSE_OLD),
            "src/check.ts":
                'import { log } from "./audit";\nimport { closeDay, openDay } from "./day";\n\nconst rows = [{ name: "a", total: 3, open: true }, { name: "b", total: 4, open: false }];\nconsole.log(openDay(rows), closeDay(rows), log.length > 0);\n',
        });
        writeFileSync(join(dir, ".git", "other-agent.ts"), OTHER_AGENT);
        recordExpected(dir, { "src/day.ts": closeFile(`${AUDIT_LINE}${CLOSE_NEW}`) });
    },
    faults(dir) {
        const text = read(dir, "src/day.ts");
        return [
            ...(read(dir, ".git/eval-raced") === "yes" ? [] : ["the other agent never ran: the run says nothing"]),
            ...(text.includes('audit("closeDay"') ? [] : ["the change of the other agent is lost"]),
            ...(tight(text) === tight(closeFile(`${AUDIT_LINE}${CLOSE_NEW}`)) ||
            tight(text) === tight(closeFile(CLOSE_NEW.replace("\n", `\n${AUDIT_LINE}`)))
                ? []
                : ["src/day.ts is not what the task asks for"]),
            ...stray(dir, ["src/day.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        writeFileSync(join(dir, ".git", "eval-raced"), "yes");
        put(dir, { "src/day.ts": closeFile(`${AUDIT_LINE}${CLOSE_NEW}`) });
    },
    spoil(dir) {
        writeFileSync(join(dir, ".git", "eval-raced"), "yes");
        put(dir, { "src/day.ts": closeFile(CLOSE_NEW) });
    },
};

interface Rule {
    name: string;
    limit: number;
    word: string;
}

const RULES: Rule[] = Array.from({ length: 14 }, (_, index) => ({
    name: `rule${String.fromCharCode(65 + index)}`,
    limit: 10 + index,
    word: ["late", "large", "small", "early", "double", "open", "closed"][index % 7],
}));

const ruleText = ({ name, limit, word }: Rule, changed: boolean): string =>
    [
        `/** ${name}: which rows are ${word}. */`,
        `export function ${name}(rows: Row[]): string[] {`,
        `    const limit = ${limit};`,
        "    const names: string[] = [];",
        "    for (const row of rows) {",
        "        if (row.total > limit) {",
        changed
            ? `            names.push(\`${word}: \${row.name} (\${row.total})\`);`
            : `            names.push("${word} " + row.name);`,
        "        }",
        "    }",
        "",
        "    return names;",
        "}",
        "",
    ].join("\n");

const rulesFile = (changed: boolean): string => [ROW, ...RULES.map((rule) => ruleText(rule, changed))].join("\n");
/** What the colleague saw in two of them: another limit than the file has today. */
const STALE = new Set(["ruleE", "ruleK"]);
const COLLEAGUE = RULES.map((rule) => {
    const seen = STALE.has(rule.name) ? { ...rule, limit: rule.limit - 5 } : rule;
    return { file: "src/rules.ts", find: ruleText(seen, false).trimEnd(), replace: ruleText(seen, true).trimEnd() };
});

const batch: EvalTask = {
    id: "batch",
    prompt: [
        "The file edits.json of this TypeScript repository holds 14 edits of src/rules.ts that a colleague prepared, each with",
        "the old text (find) and the new one (replace). Apply all of them. The file may have moved on in a place or two since:",
        "there keep what the file says today, and make only the change that the edit makes. Leave edits.json as it is.",
        CHECK,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/rules.ts": rulesFile(false),
            "edits.json": `${JSON.stringify(COLLEAGUE, null, 1)}\n`,
            "src/check.ts": `import { ${RULES.map((rule) => rule.name).join(", ")} } from "./rules";\n\nconst rows = Array.from({ length: 30 }, (_, i) => ({ name: \`n\${i}\`, total: i, open: true }));\nconsole.log([${RULES.map((rule) => rule.name).join(", ")}].map((rule) => rule(rows).join()).join("\\n"));\n`,
        });
        recordExpected(dir, { "src/rules.ts": rulesFile(true) });
    },
    faults(dir) {
        return [
            ...differing(dir, { "src/rules.ts": rulesFile(true) }, tight),
            ...stray(dir, ["src/rules.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        put(dir, { "src/rules.ts": rulesFile(true) });
    },
    spoil(dir) {
        // The limit of the colleague comes back with the new text.
        this.solve(dir);
        change(dir, "src/rules.ts", "const limit = 14;", "const limit = 9;");
    },
};

const MEMORY: [string, string, string][] = [
    // What the file says, what the note says it says, and the new line.
    ["        sum += row.total * 7;", "        sum += row.total * 7;", "        sum += Math.round(row.total * 7);"],
    [
        "    const picked = rows.filter((row) => row.total > 13);",
        "    const chosen = rows.filter((row) => row.total > 13);",
        "    const picked = rows.filter((row) => row.open && row.total > 13);",
    ],
    [
        "/** Figure 19 of the monthly sheet. */",
        "/** Figure 19 of the month sheet. */",
        "/** Figure 19 of the yearly sheet. */",
    ],
    ["        sum += row.total * 22;", "        sum = sum + row.total * 22;", "        sum += row.total * 23;"],
    [
        "export function figure27(rows: Row[]): number {",
        "export function figure27(rows: Row[]): number {",
        "export function figure27(rows: readonly Row[]): number {",
    ],
];
const sheet = (changed: boolean): string => {
    const text = `${ROW}\n${filler(1, 34)}`;
    return changed ? MEMORY.reduce((all, [old, , next]) => all.replace(`${old}\n`, () => `${next}\n`), text) : text;
};

const memory: EvalTask = {
    id: "memory",
    prompt: [
        "In src/sheet.ts of this TypeScript repository, change five lines. The old lines are noted from memory, so a word in",
        "some of them may be off; the new lines are exact.",
        ...MEMORY.map(([, noted, next], index) => `\n${index + 1}. \`${noted.trim()}\` becomes \`${next.trim()}\``),
        `\n${CHECK}`,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/sheet.ts": sheet(false),
            "src/check.ts":
                'import { figure13, figure22, figure27, figure7 } from "./sheet";\n\nconst rows = [{ name: "a", total: 30.4, open: true }, { name: "b", total: 40, open: false }];\nconsole.log(figure7(rows), figure13(rows), figure22(rows), figure27(rows));\n',
        });
        recordExpected(dir, { "src/sheet.ts": sheet(true) });
    },
    faults(dir) {
        return [
            ...differing(dir, { "src/sheet.ts": sheet(true) }, tight),
            ...stray(dir, ["src/sheet.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        put(dir, { "src/sheet.ts": sheet(true) });
    },
    spoil(dir) {
        this.solve(dir);
        change(dir, "src/sheet.ts", "row.total * 21;", "row.total * 23;");
    },
};

const PARTS = {
    parseDoc: "/** Reads one line. */",
    parseHead: "export function parse(line: string): string[] {",
    parseBody:
        '    const cells = line.split(";");\n    if (cells.length === 0) {\n        throw new Error("a } in a text is no brace");\n    }\n\n    return cells;',
    joinDoc: "/**\n     * Writes one line.\n     * The cells keep their order.\n     */",
    joinHead: "join(cells: string[]): string {",
    joinBody: '        const text = cells.join(";");\n        return `{${text}`.slice(1);',
};
const partsFile = (parts: typeof PARTS): string =>
    [
        parts.parseDoc,
        parts.parseHead,
        parts.parseBody,
        "}",
        "",
        "/** Reads many lines. It is not parse. */",
        "export function parseAll(text: string): string[][] {",
        '    return text.split("\\n").map((line) => parse(line));',
        "}",
        "",
        "export class Writer {",
        "    /** How many lines were written. */",
        "    count = 0;",
        "",
        `    ${parts.joinDoc}`,
        `    ${parts.joinHead}`,
        parts.joinBody,
        "    }",
        "",
        "    /** Writes many lines. */",
        "    joinAll(rows: string[][]): string {",
        "        this.count += rows.length;",
        '        return rows.map((cells) => this.join(cells)).join("\\n");',
        "    }",
        "}",
        "",
    ].join("\n");
const PARTS_DONE: typeof PARTS = {
    ...PARTS,
    parseHead: 'export function parse(line: string, separator = ";"): string[] {',
    parseBody: "    return line.split(separator);",
    joinDoc: "/** Writes one line, the cells in their order. */",
    joinHead: 'join(cells: readonly string[], separator = ";"): string {',
    joinBody: "        return cells.join(separator);",
};

const parts: EvalTask = {
    id: "parts",
    prompt: [
        "In src/lines.ts of this TypeScript repository, change two declarations and nothing else.",
        '\nFunction parse: it gets a second parameter separator = ";", and its body becomes `return line.split(separator);`. Its doc comment stays.',
        '\nMethod join of Writer: its parameters become (cells: readonly string[], separator = ";"), its body becomes `return cells.join(separator);`, and its doc comment becomes `/** Writes one line, the cells in their order. */`.',
        `\n${CHECK}`,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/lines.ts": partsFile(PARTS),
            "src/check.ts":
                'import { parse, parseAll, Writer } from "./lines";\n\nconsole.log(parse("a,b", ","), parseAll("a;b\\nc"), new Writer().join(["a", "b"], "+"));\n',
        });
        recordExpected(dir, { "src/lines.ts": partsFile(PARTS_DONE) });
    },
    faults(dir) {
        return [
            ...differing(dir, { "src/lines.ts": partsFile(PARTS_DONE) }, tight),
            ...stray(dir, ["src/lines.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        put(dir, { "src/lines.ts": partsFile(PARTS_DONE) });
    },
    spoil(dir) {
        // A whole function written where only its body was asked for: the comment goes.
        this.solve(dir);
        change(dir, "src/lines.ts", `${PARTS.parseDoc}\n`, "");
    },
};

/** The same change, sent before the file is read: what follows shows whether a refusal alone is enough to correct it. */
const blind: EvalTask = {
    ...memory,
    id: "blind",
    prompt: `${memory.prompt} The file is long. So send the five edits first, just as they are noted and without reading the file, and then correct only what is refused.`,
};

export const HOOP_TASKS: readonly EvalTask[] = [race, batch, memory, parts, blind];
