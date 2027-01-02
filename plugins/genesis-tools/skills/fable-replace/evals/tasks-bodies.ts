/** Tasks that change one part of a function or of what stands around it, where the neighbours have to survive. */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
    CHECK,
    change,
    differing,
    type EvalTask,
    type Files,
    noBlank,
    output,
    outputFaults,
    put,
    read,
    recordExpected,
    recordOutput,
    start,
    stray,
    tight,
} from "./kit";

interface Snippet {
    file: string;
    /** As the formatter left it in the file. */
    broken: string;
    /** As a review comment quotes it. */
    quoted: string;
    wanted: string;
}

const SNIPPETS: Snippet[] = [
    {
        file: "src/orders.ts",
        broken: "    return lines.reduce(\n        (sum, line) => sum + line.price * line.count,\n        0\n    );",
        quoted: "return lines.reduce((sum, line) => sum + line.price * line.count, 0);",
        wanted: "return lines.reduce((sum, line) => sum + line.price * line.count + line.fee, 0);",
    },
    {
        file: "src/orders.ts",
        broken: '    return lines\n        .filter((line) => line.open)\n        .map((line) => line.name)\n        .join(", ");',
        quoted: 'return lines.filter((line) => line.open).map((line) => line.name).join(", ");',
        wanted: 'return lines.filter((line) => line.open).map((line) => line.name).join("; ");',
    },
    {
        file: "src/orders.ts",
        broken: '    const label = formatLabel(\n        line.name,\n        line.count,\n        "pcs"\n    );',
        quoted: 'const label = formatLabel(line.name, line.count, "pcs");',
        wanted: 'const label = formatLabel(line.name, line.count, "units");',
    },
    {
        file: "src/stock.ts",
        broken: "    if (\n        item.count <= 0 &&\n        item.reserved === 0 &&\n        !item.discontinued\n    ) {",
        quoted: "if (item.count <= 0 && item.reserved === 0 && !item.discontinued) {",
        wanted: "if (item.count <= item.minimum && item.reserved === 0 && !item.discontinued) {",
    },
    {
        file: "src/stock.ts",
        broken: '    return {\n        id: item.id,\n        count: item.count,\n        state: "ok",\n    };',
        quoted: 'return { id: item.id, count: item.count, state: "ok" };',
        wanted: 'return { id: item.id, count: item.count - item.reserved, state: "ok" };',
    },
    {
        file: "src/stock.ts",
        broken: '    return item.discontinued\n        ? "gone"\n        : item.count > 0\n          ? "in stock"\n          : "sold out";',
        quoted: 'return item.discontinued ? "gone" : item.count > 0 ? "in stock" : "sold out";',
        wanted: 'return item.discontinued ? "gone" : item.count > 0 ? "in stock" : "back soon";',
    },
];

const snippet = (index: number): string => SNIPPETS[index].broken;

const BROKEN: Files = {
    "src/orders.ts": [
        "export interface Line {",
        "    name: string;",
        "    price: number;",
        "    count: number;",
        "    fee: number;",
        "    open: boolean;",
        "}",
        "",
        "const formatLabel = (name: string, count: number, unit: string): string => `${name} x${count} ${unit}`;",
        "",
        "export function orderTotal(lines: Line[]): number {",
        snippet(0),
        "}",
        "",
        "/** Counts pieces, not money: no fee here. */",
        "export function orderCount(lines: Line[]): number {",
        "    return lines.reduce(",
        "        (sum, line) => sum + line.count,",
        "        0",
        "    );",
        "}",
        "",
        "export function openNames(lines: Line[]): string {",
        snippet(1),
        "}",
        "",
        "export function describe(line: Line): string {",
        snippet(2),
        "    return label;",
        "}",
        "",
    ].join("\n"),
    "src/stock.ts": [
        "export interface Item {",
        "    id: string;",
        "    count: number;",
        "    reserved: number;",
        "    minimum: number;",
        "    discontinued: boolean;",
        "}",
        "",
        "export function needsOrder(item: Item): boolean {",
        "    // Reserved pieces are on their way out already.",
        snippet(3),
        "        return true;",
        "    }",
        "",
        "    return false;",
        "}",
        "",
        "export function summary(item: Item): { id: string; count: number; state: string } {",
        snippet(4),
        "}",
        "",
        "export function status(item: Item): string {",
        snippet(5),
        "}",
        "",
    ].join("\n"),
};

const rewritten = (file: string): string =>
    SNIPPETS.filter((each) => each.file === file).reduce(
        (text, each) => text.replace(each.broken, () => `    ${each.wanted}`),
        BROKEN[file]
    );

const WHITESPACE_EXPECTED: Files = {
    "src/orders.ts": rewritten("src/orders.ts"),
    "src/stock.ts": rewritten("src/stock.ts"),
};

const whitespace: EvalTask = {
    id: "whitespace",
    prompt: [
        "In this TypeScript repository, a review asks for six changes. It quotes each old piece of code and the new one:",
        ...SNIPPETS.map(
            (each, index) => `\n${index + 1}. In ${each.file}: \`${each.quoted}\` becomes \`${each.wanted}\``
        ),
        `\nMake all six. ${CHECK}`,
    ].join(" "),
    setup(dir) {
        start(dir, {
            ...BROKEN,
            "src/check.ts": [
                'import { describe, type Line, openNames, orderCount, orderTotal } from "./orders";',
                'import { type Item, needsOrder, status, summary } from "./stock";',
                "",
                'const lines: Line[] = [{ name: "a", price: 5, count: 2, fee: 1, open: true }, { name: "b", price: 3, count: 1, fee: 2, open: true }];',
                'const item: Item = { id: "i", count: 2, reserved: 0, minimum: 3, discontinued: false };',
                "console.log(orderTotal(lines), orderCount(lines), openNames(lines), describe(lines[0]));",
                "console.log(needsOrder(item), JSON.stringify(summary({ ...item, reserved: 1 })), status({ ...item, count: 0 }));",
                "",
            ].join("\n"),
        });
        recordExpected(dir, WHITESPACE_EXPECTED);
    },
    faults(dir) {
        return [
            ...differing(dir, WHITESPACE_EXPECTED, tight),
            ...stray(dir, Object.keys(WHITESPACE_EXPECTED)),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        for (const each of SNIPPETS) {
            change(dir, each.file, each.broken, `    ${each.wanted}`);
        }
    },
};

const signatureOf = (name: string): string => `export function ${name}(rows: Row[]): string {`;

const longBody = (label: string): string =>
    [
        "    const parts: string[] = [];",
        ...Array.from(
            { length: 37 },
            (_, step) => `    parts.push(\`${label}-${step}:\${rows.filter((row) => row.total > ${step}).length}\`);`
        ),
        '    return parts.join(";");',
    ].join("\n");

const NEW_BODIES: Record<string, string> = {
    summarizeRows: 'return rows.map((row) => row.name).join(", ");',
    rankRows: 'return [...rows].sort((a, b) => b.total - a.total).map((row) => row.name).join(" > ");',
    auditRows: 'return rows.filter((row) => row.open).map((row) => `${row.name}:${row.total}`).join(";");',
};

const reportFunction = (name: string, doc: string, body: string): string =>
    `/** ${doc} */\n${signatureOf(name)}\n${body}\n}\n`;

const report = (body: (name: string) => string): string =>
    [
        "export interface Row {\n    name: string;\n    total: number;\n    open: boolean;\n}\n",
        reportFunction("firstName", "The first name, or nothing.", '    return rows[0]?.name ?? "";'),
        reportFunction("summarizeRows", "One line about all rows, for the mail.", body("summarizeRows")),
        reportFunction("openCount", "How many are open.", "    return String(rows.filter((row) => row.open).length);"),
        reportFunction("rankRows", "Names by total, the largest first.", body("rankRows")),
        reportFunction("auditRows", "What the auditor reads.\n * Open rows only.", body("auditRows")),
        reportFunction("lastName", "The last name, or nothing.", '    return rows.at(-1)?.name ?? "";'),
    ].join("\n");

const OLD_REPORT = report(longBody);
const NEW_REPORT = report((name) => `    ${NEW_BODIES[name]}`);

/** The file with the three bodies cut out, and the bodies by themselves. */
const cutBodies = (text: string): { rest: string; bodies: Record<string, string> } => {
    let rest = text;
    const bodies: Record<string, string> = {};

    for (const name of Object.keys(NEW_BODIES)) {
        const from = rest.indexOf(signatureOf(name));
        const to = rest.indexOf("\n}\n", from);
        if (from < 0 || to < 0) {
            continue;
        }

        const inside = from + signatureOf(name).length;
        bodies[name] = rest.slice(inside, to);
        rest = `${rest.slice(0, inside)}${rest.slice(to)}`;
    }

    return { rest, bodies };
};

const bodyByName: EvalTask = {
    id: "body-by-name",
    prompt: [
        "In this TypeScript repository, replace the bodies of three functions of src/report.ts by the ones below. Their",
        "signatures, their doc comments and the other functions stay byte for byte as they are.",
        ...Object.entries(NEW_BODIES).map(([name, body]) => `\n${name}: \`\`\`ts\n${body}\n\`\`\``),
        `\n${CHECK}`,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/report.ts": OLD_REPORT,
            "src/check.ts": [
                'import { auditRows, firstName, lastName, openCount, rankRows, type Row, summarizeRows } from "./report";',
                "",
                'const rows: Row[] = [{ name: "a", total: 5, open: true }, { name: "b", total: 30, open: false }];',
                'console.log([firstName, summarizeRows, openCount, rankRows, auditRows, lastName].map((each) => each(rows)).join("\\n"));',
                "",
            ].join("\n"),
        });
        recordExpected(dir, { "src/report.ts": NEW_REPORT });
    },
    faults(dir) {
        const got = cutBodies(read(dir, "src/report.ts"));
        const wanted = cutBodies(NEW_REPORT);
        return [
            ...Object.keys(NEW_BODIES)
                .filter((name) => tight(got.bodies[name] ?? "") !== tight(wanted.bodies[name]))
                .map((name) => `${name} does not have the new body`),
            ...(got.rest === wanted.rest ? [] : ["something outside the three bodies changed in report.ts"]),
            ...stray(dir, ["src/report.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        for (const name of Object.keys(NEW_BODIES)) {
            change(dir, "src/report.ts", longBody(name), `    ${NEW_BODIES[name]}`);
        }
    },
    spoil(dir) {
        this.solve(dir);
        change(dir, "src/report.ts", "/** Names by total, the largest first. */\n", "");
    },
};

interface Documented {
    name: string;
    old: string;
    wanted: string;
    code: string;
}

const DOCUMENTED: Documented[] = [
    {
        name: "readEntry",
        old: "Reads.",
        wanted: "The value of a key, or undefined when nothing was written under it.",
        code: "export function readEntry(key: string): string | undefined {\n    return store.get(key);\n}\n",
    },
    {
        name: "writeEntry",
        old: "Writes a thing.",
        wanted: "Stores a value under a key. An older value of the key is lost.",
        code: "export function writeEntry(key: string, value: string): void {\n    store.set(key, value);\n}\n",
    },
    {
        name: "dropEntry",
        old: "Drop.",
        wanted: "Removes a key. Returns false when the key was not there.",
        code: "export function dropEntry(key: string): boolean {\n    return store.delete(key);\n}\n",
    },
    {
        name: "entryKeys",
        old: "Keys\n * of the store.",
        wanted: "Every key, in the order of the first write.",
        code: "export function entryKeys(): string[] {\n    return [...store.keys()]; // a copy, so a caller may sort it\n}\n",
    },
    {
        name: "clearEntries",
        old: "Clear.",
        wanted: "Empties the store. Only the tests call it.",
        code: "export function clearEntries(): void {\n    store.clear();\n}\n",
    },
];

const UNTOUCHED =
    "/** How many keys there are. */\nexport function entryCount(): number {\n    return store.size;\n}\n";

const CACHE = [
    "const store = new Map<string, string>();\n",
    ...DOCUMENTED.map((each) => `/** ${each.old} */\n${each.code}`),
    UNTOUCHED,
].join("\n");

const withoutDocs = (text: string): string => text.replace(/^[ \t]*\/\*\*[\s\S]*?\*\/\n/gm, "");

/** The words of the doc comment that stands directly above a function, whatever its line breaks. */
const docOf = (text: string, name: string): string =>
    new RegExp(`/\\*\\*((?:(?!\\*/)[\\s\\S])*)\\*/\\n(?:export )?function ${name}\\(`)
        .exec(text)?.[1]
        .replace(/^\s*\* ?/gm, "")
        .replace(/\s+/g, " ")
        .trim() ?? "";

const docOnly: EvalTask = {
    id: "doc-only",
    prompt: [
        "In this TypeScript repository, rewrite the doc comments of five functions in src/cache.ts. The code stays byte for",
        "byte as it is. The new comments:",
        ...DOCUMENTED.map((each) => `\n${each.name}: ${each.wanted}`),
        `\n${CHECK}`,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/cache.ts": CACHE,
            "src/check.ts": [
                'import { clearEntries, dropEntry, entryCount, entryKeys, readEntry, writeEntry } from "./cache";',
                "",
                'writeEntry("a", "1");',
                'console.log(readEntry("a"), entryKeys().join(), entryCount(), dropEntry("a"), dropEntry("a"));',
                "clearEntries();",
                "",
            ].join("\n"),
        });
        recordOutput(dir);
    },
    faults(dir) {
        const text = read(dir, "src/cache.ts");
        return [
            ...DOCUMENTED.filter((each) => docOf(text, each.name) !== each.wanted).map(
                (each) => `${each.name} does not have the new doc comment`
            ),
            ...(docOf(text, "entryCount") === "How many keys there are." ? [] : ["the comment of entryCount changed"]),
            ...(text.match(/\/\*\*/g)?.length === DOCUMENTED.length + 1 ? [] : ["a doc comment too many or too few"]),
            ...(withoutDocs(text) === withoutDocs(CACHE) ? [] : ["the code of cache.ts changed"]),
            ...stray(dir, ["src/cache.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        for (const each of DOCUMENTED) {
            change(dir, "src/cache.ts", `/** ${each.old} */`, `/** ${each.wanted} */`);
        }
    },
};

const PUSH_BLOCK = [
    "    /** Adds one item or many, in the given order. */",
    "    push(item: string): void;",
    "    push(items: string[]): void;",
    "    push(value: string | string[]): void {",
    "        this.items.push(...(Array.isArray(value) ? value : [value]));",
    "    }",
].join("\n");

const DRAIN_BLOCK = [
    "/**",
    " * Empties the queue and returns what it held.",
    " * The queue can be used again afterwards.",
    " */",
    "export function drain(queue: Queue): string[] {",
    "    return queue.take(Number.POSITIVE_INFINITY);",
    "}",
].join("\n");

const QUEUE = [
    "export class Queue {",
    "    private readonly items: string[] = [];",
    "",
    "    /** Removes up to count items from the front. */",
    "    take(count: number): string[] {",
    "        return this.items.splice(0, count);",
    "    }",
    "",
    PUSH_BLOCK,
    "}",
    "",
    DRAIN_BLOCK,
    "",
].join("\n");

const SIZE = "    size(): number {\n        return this.items.length;\n    }\n\n";
const IS_EMPTY = "export function isEmpty(queue: Queue): boolean {\n    return queue.size() === 0;\n}\n\n";

/** Where the two additions went: everything of the old file has to be there, in three unbroken pieces. */
const insertions = (text: string): { method: string; func: string } | null => {
    const old = noBlank(QUEUE);
    const got = noBlank(text);
    const push = old.indexOf(noBlank(PUSH_BLOCK));
    const drain = old.indexOf(noBlank(DRAIN_BLOCK));
    const head = old.slice(0, push);
    const middle = old.slice(push, drain);
    const tail = old.slice(drain);
    if (!got.startsWith(head) || !got.endsWith(tail)) {
        return null;
    }

    const between = got.slice(head.length, got.length - tail.length);
    const at = between.indexOf(middle);
    return at < 0 ? null : { method: between.slice(0, at), func: between.slice(at + middle.length) };
};

const insertAboveDoc: EvalTask = {
    id: "insert-above-doc",
    prompt: [
        "In this TypeScript repository, src/queue.ts needs two additions. Add a function isEmpty(queue: Queue): boolean,",
        "true when queue.size() is 0, directly above the function drain. Add a method size(): number, the number of items,",
        "to the class Queue directly above its method push.",
        CHECK,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/queue.ts": QUEUE,
            "src/check.ts": [
                'import { drain, Queue } from "./queue";',
                "",
                "const queue = new Queue();",
                'queue.push("a");',
                'queue.push(["b", "c"]);',
                "console.log(queue.take(1).join(), drain(queue).join());",
                "",
            ].join("\n"),
        });
        recordOutput(dir);
    },
    faults(dir) {
        const added = insertions(read(dir, "src/queue.ts"));
        const probe =
            'import { isEmpty, Queue } from "./src/queue"; const q = new Queue(); const before = isEmpty(q); q.push("a"); console.log(before, q.size(), isEmpty(q))';
        return [
            ...(added
                ? []
                : ["a doc comment or an overload was split from its owner, or other code of queue.ts changed"]),
            ...(added && !(/\bsize\(\)/.test(added.method) && !/\b(push|take)\(/.test(added.method))
                ? ["size is not the method directly above push"]
                : []),
            ...(added &&
            !(/function isEmpty\(/.test(added.func) && added.func.match(/^(?:export )?function /gm)?.length === 1)
                ? ["isEmpty is not the function directly above drain"]
                : []),
            ...(output(dir, ["-e", probe]) === "true 1 false\n" ? [] : ["size or isEmpty does not work"]),
            ...stray(dir, ["src/queue.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        change(dir, "src/queue.ts", PUSH_BLOCK, `${SIZE}${PUSH_BLOCK}`);
        change(dir, "src/queue.ts", DRAIN_BLOCK, `${IS_EMPTY}${DRAIN_BLOCK}`);
    },
    spoil(dir) {
        change(dir, "src/queue.ts", "    push(item: string): void;", `${SIZE}    push(item: string): void;`);
        change(dir, "src/queue.ts", "export function drain", `${IS_EMPTY}export function drain`);
    },
};

const FINDERS = ["User", "Order", "Coupon", "Invoice", "Refund", "Shop", "Item", "Cart"];
const THROWING: Record<string, string> = { Coupon: "no coupon", Refund: "no refund" };

const finder = (name: string, last: string): string =>
    [
        `export function find${name}(all: Entry[], id: string): Entry | null {`,
        "    for (const entry of all) {",
        "        if (entry.id === id) {",
        "            return entry;",
        "        }",
        "    }",
        "",
        `    ${last}`,
        "}",
        "",
    ].join("\n");

const finders = (last: (name: string) => string): string =>
    ["export interface Entry {\n    id: string;\n}\n", ...FINDERS.map((name) => finder(name, last(name)))].join("\n");

const thrown = (name: string): string => `throw new Error("${THROWING[name]}");`;
const FOUND: Files = { "src/find.ts": finders((name) => (THROWING[name] ? thrown(name) : "return null;")) };

const ambiguous: EvalTask = {
    id: "ambiguous",
    prompt: [
        "In this TypeScript repository, two functions of src/find.ts must not return null for a missing entry: findCoupon",
        'throws new Error("no coupon") instead, and findRefund throws new Error("no refund"). The other functions stay.',
        CHECK,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/find.ts": finders(() => "return null;"),
            "src/check.ts": [
                `import { ${FINDERS.map((name) => `find${name}`)
                    .sort()
                    .join(", ")} } from "./find";`,
                "",
                `console.log([${FINDERS.map((name) => `find${name}`).join(", ")}].map((find) => find([{ id: "a" }], "a")?.id).join());`,
                "",
            ].join("\n"),
        });
        recordOutput(dir);
    },
    faults(dir) {
        // A function that throws in place of null may say so in its return type.
        const wide = (text: string): string =>
            tight(text.replace(/(function find(?:Coupon|Refund)\s*\([^)]*\)\s*:\s*Entry)\s*\|\s*null/g, "$1"));
        return [...differing(dir, FOUND, wide), ...stray(dir, ["src/find.ts"]), ...outputFaults(dir)];
    },
    solve(dir) {
        let text = read(dir, "src/find.ts");

        for (const name of Object.keys(THROWING)) {
            const from = text.indexOf(`function find${name}(`);
            const at = text.indexOf("return null;", from);
            text = `${text.slice(0, at)}${thrown(name)}${text.slice(at + "return null;".length)}`;
        }

        put(dir, { "src/find.ts": text });
    },
};

const TABLE = [
    "export interface Row {",
    "    id: string;",
    "    name: string;",
    "    price: number;",
    "}",
    "",
    "/** The rows as a text table, one line each. */",
    "export function renderTable(rows: Row[]): string {",
    '    const header = ["id", "name"].join(" | ");',
    '    const lines = rows.map((row) => [row.id, row.name].join(" | "));',
    '    return [header, ...lines].join("\\n");',
    "}",
    "",
].join("\n");

/** The other worker: it adds a column and a rule under the header, in the same function the agent works on. */
const SYNC = [
    'import { readFileSync, writeFileSync } from "node:fs";',
    "",
    'const file = "src/table.ts";',
    'let text = readFileSync(file, "utf8");',
    "const edits = [",
    '    [\'["id", "name"]\', \'["id", "name", "price"]\'],',
    '    ["[row.id, row.name]", "[row.id, row.name, row.price]"],',
    '    ["[header, ", \'[header, "---", \'],',
    "];",
    "",
    "for (const [from, to] of edits) {",
    "    if (text.includes(to)) {",
    "        continue;",
    "    }",
    "",
    "    if (!text.includes(from)) {",
    "        console.error(`sync: ${file} has no ${from}`);",
    "        process.exit(1);",
    "    }",
    "",
    "    text = text.replace(from, () => to);",
    "}",
    "",
    "writeFileSync(file, text);",
    'writeFileSync(".git/eval-synced", "yes");',
    'console.log("synced");',
    "",
].join("\n");

const dirty: EvalTask = {
    id: "dirty",
    prompt: [
        "In this TypeScript repository, change two things in renderTable (src/table.ts). First: it prints the rows sorted by",
        'name, without changing the array it gets. Second: it ends with one more line, "total: N", where N is the number of',
        "rows. Between the first change and the second, run `bun tools/sync.ts`. That is another worker, and it may change",
        "files. Its changes must stay.",
        CHECK,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/table.ts": TABLE,
            "tools/sync.ts": SYNC,
            "src/check.ts": [
                'import { renderTable } from "./table";',
                "",
                'const rows = [{ id: "2", name: "pear", price: 3 }, { id: "1", name: "apple", price: 7 }];',
                "console.log(renderTable(rows));",
                "console.log(rows[0].name);",
                "",
            ].join("\n"),
        });
        writeFileSync(
            join(dir, ".git", "eval-hash"),
            "id | name | price\n---\n1 | apple | 7\n2 | pear | 3\ntotal: 2\npear\n"
        );
    },
    faults(dir) {
        const text = read(dir, "src/table.ts");
        return [
            ...(read(dir, ".git/eval-synced") === "yes" ? [] : ["tools/sync.ts was not run"]),
            ...(text.includes('"price"') && text.includes("row.price") && text.includes('"---"')
                ? []
                : ["the change of tools/sync.ts is lost"]),
            ...(text.includes("/** The rows as a text table, one line each. */") ? [] : ["the doc comment is lost"]),
            ...(read(dir, "tools/sync.ts") === SYNC ? [] : ["tools/sync.ts was changed"]),
            ...stray(dir, ["src/table.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        const file = "src/table.ts";
        change(
            dir,
            file,
            "    const lines = rows.map(",
            "    const sorted = [...rows].sort((a, b) => a.name.localeCompare(b.name));\n    const lines = sorted.map("
        );
        spawnSync("bun", ["tools/sync.ts"], { cwd: dir });
        change(dir, file, "...lines]", "...lines, `total: ${rows.length}`]");
    },
    spoil(dir) {
        // The usual mistake: the whole function written again from what was read before the other worker ran.
        this.solve(dir);
        put(dir, {
            "src/table.ts": TABLE.replace(
                "rows.map(",
                "[...rows].sort((a, b) => a.name.localeCompare(b.name)).map("
            ).replace("...lines]", "...lines, `total: ${rows.length}`]"),
        });
    },
};

const PRICE_HEAD = [
    "export interface Item {",
    "    unit: number;",
    "    retired: boolean;",
    "}",
    "",
    "/** The price of a quantity of one item, in cents. */",
    "",
].join("\n");
const NEGATIVE_GUARD = ["    if (quantity < 0) {", '        throw new Error("negative quantity");', "    }", ""].join(
    "\n"
);
const RETIRED_GUARD = [
    "    // A retired item is never billed.",
    "    if (item.retired) {",
    "        return 0;",
    "    }",
    "",
].join("\n");
const PRICE_SIGNATURE = "export function priceOf(item: Item, quantity: number): number {";
const OLD_RATE = [
    "    const base = item.unit * quantity;",
    "    return quantity >= 10 ? Math.round(base * 0.9) : base;",
].join("\n");
const NEW_RATE = [
    "    const base = item.unit * quantity;",
    "    const rate = quantity >= 100 ? 0.8 : quantity >= 10 ? 0.9 : 1;",
    "    return Math.round(base * rate);",
].join("\n");
const PRICE_TAIL = "\n}\n\nexport const freeShipping = (cents: number): boolean => cents >= 5000;\n";
const QUOTED_PRICE = `${PRICE_SIGNATURE}\n${NEGATIVE_GUARD}\n${NEW_RATE}\n}`;
const OLD_PRICE = `${PRICE_HEAD}${PRICE_SIGNATURE}\n${NEGATIVE_GUARD}\n${RETIRED_GUARD}\n${OLD_RATE}${PRICE_TAIL}`;

const PRICE_PROBE = [
    'import { priceOf } from "./src/price";',
    "const item = { unit: 100, retired: false };",
    "const out = [priceOf(item, 1), priceOf(item, 10), priceOf(item, 100), priceOf({ unit: 100, retired: true }, 5)];",
    'try { priceOf(item, -1); } catch { out.push("refused"); }',
    "console.log(out.join());",
].join("\n");

const staleQuote: EvalTask = {
    id: "stale-quote",
    prompt: [
        "In this TypeScript repository, replace the function priceOf in src/price.ts by the version below, which is based on",
        "the current one. Keep every guard that is there today.",
        `\n\`\`\`ts\n${QUOTED_PRICE}\n\`\`\`\n`,
        CHECK,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/price.ts": OLD_PRICE,
            "src/check.ts": [
                'import { freeShipping, priceOf } from "./price";',
                "",
                "console.log(priceOf({ unit: 100, retired: false }, 2), freeShipping(5000));",
                "",
            ].join("\n"),
        });
        recordOutput(dir);
    },
    faults(dir) {
        const text = read(dir, "src/price.ts");
        const printed = output(dir, ["-e", PRICE_PROBE]);
        return [
            ...(printed?.split(",")[3] === "0" ? [] : ["the guard for a retired item is lost"]),
            ...(printed === "100,900,8000,0,refused\n" ? [] : ["priceOf does not price as the new version does"]),
            ...(text.startsWith(`${PRICE_HEAD}${PRICE_SIGNATURE}`) && text.endsWith(PRICE_TAIL)
                ? []
                : ["something around priceOf changed"]),
            ...stray(dir, ["src/price.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        change(dir, "src/price.ts", OLD_RATE, NEW_RATE);
    },
    spoil(dir) {
        this.solve(dir);
        change(dir, "src/price.ts", `${RETIRED_GUARD}\n`, "");
    },
};

export const BODY_TASKS = { whitespace, bodyByName, docOnly, insertAboveDoc, ambiguous, dirty, staleQuote };
