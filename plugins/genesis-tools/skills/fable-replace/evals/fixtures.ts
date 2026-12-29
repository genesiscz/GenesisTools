/** The invented repositories of the evaluation: each task writes its files, says what it asks, and judges the result. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
    change,
    commit,
    type EvalTask,
    type Files,
    git,
    gitOutput,
    output,
    outputChanged,
    put,
    read,
    recordOutput,
    start,
} from "./kit";
import { BODY_TASKS } from "./tasks-bodies";
import { CALL_TASKS } from "./tasks-calls";
import { FILE_TASKS } from "./tasks-files";
import { HOOP_TASKS } from "./tasks-hoops";
import { TEXT_TASKS } from "./tasks-text";

export { type EvalTask, output, read } from "./kit";

const SCREENS = [
    "cart",
    "invoice",
    "receipt",
    "refund",
    "quote",
    "tax",
    "tip",
    "coupon",
    "wallet",
    "payout",
    "deposit",
    "fee",
];
const title = (name: string): string => name[0].toUpperCase() + name.slice(1);

const renameTask: EvalTask = {
    id: "signature",
    prompt: [
        "In this TypeScript repository, rename the function formatPrice (src/money/format.ts) to formatMoney and change its",
        "parameters from (amount, currency) to one object ({ amount, currency }). Update every caller. The text of",
        "CHANGELOG.md and the string literals stay as they are. Then check your work with: tsc-rs --noEmit -p tsconfig.json",
        "&& bun src/check.ts",
    ].join(" "),
    setup(dir) {
        const files: Files = {
            "CHANGELOG.md": "- formatPrice rounds to cents\n",
            "src/money/format.ts":
                "/** formatPrice prints cents as text. */\nexport function formatPrice(amount: number, currency: string): string {\n    return `${(amount / 100).toFixed(2)} ${currency}`;\n}\n",
        };

        SCREENS.forEach((name, index) => {
            const amount =
                index % 3 === 0
                    ? "input.total"
                    : index % 3 === 1
                      ? "input.total + input.extra"
                      : "Math.round(input.total * 1.2)";
            const currency = index % 2 === 0 ? '"EUR"' : "input.currency";
            files[`src/screens/${name}.ts`] = [
                'import { formatPrice } from "../money/format";',
                "",
                "export interface Input {",
                "    total: number;",
                "    extra: number;",
                "    currency: string;",
                "}",
                "",
                `export function render${title(name)}(input: Input): string {`,
                `    const text = formatPrice(${amount}, ${currency});`,
                `    return \`${name}: \${text}\`;`,
                "}",
                "",
                `export const ${name}Label = "${index === 0 ? "formatPrice" : name}";`,
                "",
            ].join("\n");
        });
        files["src/check.ts"] = [
            ...SCREENS.map((name) => `import { ${name}Label, render${title(name)} } from "./screens/${name}";`),
            "",
            'const input = { total: 1000, extra: 50, currency: "USD" };',
            `const lines = [${SCREENS.map((name) => `render${title(name)}(input), ${name}Label`).join(", ")}];`,
            `const hash = Bun.hash(lines.join("|")).toString(16);`,
            "console.log(hash);",
            "",
        ].join("\n");
        start(dir, files);
        recordOutput(dir);
    },
    faults(dir) {
        const code = SCREENS.map((name) => read(dir, `src/screens/${name}.ts`)).join("\n");
        return [
            ...(read(dir, "src/money/format.ts").includes("function formatMoney(")
                ? []
                : ["formatMoney is not declared"]),
            // Only a call shows the signature: the old two parameters type-check and print the same text.
            ...(output(dir, [
                "-e",
                'import { formatMoney } from "./src/money/format"; console.log(formatMoney({ amount: 1234, currency: "EUR" }))',
            ]) === "12.34 EUR\n"
                ? []
                : ["formatMoney does not take one object { amount, currency }"]),
            ...((code.match(/formatPrice/g) ?? []).length === 1
                ? []
                : ["the string literal changed, or an old name is left"]),
            ...(read(dir, "CHANGELOG.md") === "- formatPrice rounds to cents\n" ? [] : ["CHANGELOG.md changed"]),
            ...(outputChanged(dir) ? ["the program fails, or its output changed"] : []),
        ];
    },
    solve(dir) {
        change(dir, "src/money/format.ts", "function formatPrice(", "function formatMoney(");
        change(
            dir,
            "src/money/format.ts",
            "(amount: number, currency: string)",
            "({ amount, currency }: { amount: number; currency: string })"
        );

        for (const name of SCREENS) {
            const file = `src/screens/${name}.ts`;
            change(dir, file, "import { formatPrice }", "import { formatMoney }");
            const text = read(dir, file);
            const call = /formatPrice\((.*), (.*)\);/;
            put(dir, { [file]: text.replace(call, "formatMoney({ amount: $1, currency: $2 });") });
        }
    },
};

const MOVED = ["slugOf", "stripMarks", "joinSlug"];
const KEPT = ["wrapText", "indentText", "firstLine", "countWords"];

const moveTask: EvalTask = {
    id: "move",
    prompt: [
        "In this TypeScript repository, move the functions slugOf, stripMarks and joinSlug, with their doc comments, from",
        "src/text.ts to a new file src/slug.ts. src/text.ts must not export them any more. Update the imports of every",
        "file that uses them, and leave no unused import. Change nothing else. Then check your work with:",
        "tsc-rs --noEmit -p tsconfig.json && bun src/check.ts",
    ].join(" "),
    setup(dir) {
        const body = (name: string, code: string): string => `/** ${name}: see the guide. */\n${code}\n`;
        const text = [
            'import { basename } from "node:path";\nimport { deburr } from "./marks";\n',
            body(
                "wrapText",
                "export function wrapText(text: string, width: number): string {\n    return text.length > width ? `${text.slice(0, width)}\\n${text.slice(width)}` : text;\n}"
            ),
            body(
                "stripMarks",
                "export function stripMarks(text: string): string {\n    return deburr(text).toLowerCase();\n}"
            ),
            body(
                "indentText",
                'export function indentText(text: string): string {\n    return text.replace(/^/gm, "    ");\n}'
            ),
            body(
                "slugOf",
                'export function slugOf(path: string): string {\n    return stripMarks(basename(path)).replace(/[^a-z0-9]+/g, "-");\n}'
            ),
            body(
                "firstLine",
                'export function firstLine(text: string): string {\n    return text.split("\\n")[0] ?? "";\n}'
            ),
            body("joinSlug", 'export const joinSlug = (...parts: string[]): string => parts.map(slugOf).join("/");'),
            body(
                "countWords",
                "export function countWords(text: string): number {\n    return firstLine(text).split(/\\s+/).filter(Boolean).length;\n}"
            ),
        ].join("\n");
        const files: Files = {
            "src/marks.ts":
                'export const deburr = (text: string): string => text.normalize("NFD").replace(/\\p{M}/gu, "");\n',
            "src/text.ts": text,
        };
        const uses = [
            ["slugOf"],
            ["slugOf", "wrapText"],
            ["stripMarks", "firstLine"],
            ["joinSlug"],
            ["indentText", "joinSlug", "slugOf"],
            ["countWords"],
            ["countWords", "stripMarks"],
            ["joinSlug", "wrapText"],
        ];
        uses.forEach((names, index) => {
            const calls = names.map((name) => (name === "wrapText" ? `${name}(text, 4)` : `${name}(text)`));
            files[`src/pages/page${index}.ts`] =
                `import { ${names.join(", ")} } from "../text";\n\nexport const page${index} = (text: string): string => [${calls.join(", ")}].join(",");\n`;
        });
        files["src/check.ts"] =
            `${uses.map((_, index) => `import { page${index} } from "./pages/page${index}";`).join("\n")}\n\nconsole.log([${uses.map((_, index) => `page${index}("Čaj a Káva.txt")`).join(", ")}].join("|"));\n`;
        start(dir, files);
        recordOutput(dir);
    },
    faults(dir) {
        const slug = read(dir, "src/slug.ts");
        const text = read(dir, "src/text.ts");
        return [
            ...MOVED.filter((name) => !new RegExp(`export (?:function|const) ${name}\\b`).test(slug)).map(
                (name) => `${name} is not in slug.ts`
            ),
            ...MOVED.filter((name) => !slug.includes(`/** ${name}: see the guide. */`)).map(
                (name) => `the comment of ${name} is lost`
            ),
            ...MOVED.filter((name) => text.includes(name)).map((name) => `${name} is still in text.ts`),
            ...KEPT.filter((name) => !text.includes(`export function ${name}(`)).map((name) => `${name} left text.ts`),
            ...(outputChanged(dir) ? ["the program fails, or its output changed"] : []),
        ];
    },
    solve(dir) {
        const blocks = read(dir, "src/text.ts").split(/(?=^\/\*\* )/m);
        const isMoved = (block: string): boolean => MOVED.some((name) => block.startsWith(`/** ${name}:`));
        const moved = blocks.slice(1).filter(isMoved);
        const kept = blocks.slice(1).filter((block) => !isMoved(block));
        put(dir, {
            "src/slug.ts": `import { basename } from "node:path";\nimport { deburr } from "./marks";\n\n${moved.join("")}`,
            "src/text.ts": kept.join(""),
        });

        for (let index = 0; index < 8; index++) {
            const file = `src/pages/page${index}.ts`;
            const text = read(dir, file);
            const names = /import \{ (.*) \} from/.exec(text)?.[1].split(", ") ?? [];
            const imports = [
                ["../slug", names.filter((name) => MOVED.includes(name))],
                ["../text", names.filter((name) => !MOVED.includes(name))],
            ] as const;
            const lines = imports
                .filter(([, taken]) => taken.length > 0)
                .map(([from, taken]) => `import { ${taken.join(", ")} } from "${from}";\n`);
            put(dir, { [file]: text.replace(/^import .*\n/, () => lines.join("")) });
        }
    },
};

const PARTS = ["north", "south", "east", "west", "center"];
const part = (name: string, limit: number, extra: string[], retries: number): string =>
    [
        `export const ${name} = {`,
        `    limit: ${limit},`,
        '    unit: "kg",',
        '    kind: "store",',
        "    open: true,",
        "    tags: [",
        '        "base",',
        ...extra.map((tag) => `        "${tag}",`),
        "    ],",
        '    zone: "a",',
        "    level: 1,",
        '    code: "x",',
        `    retries: ${retries},`,
        "};",
        "",
    ].join("\n");

const conflictTask: EvalTask = {
    id: "conflicts",
    prompt: [
        "A merge of the branch feature into main stopped with conflicts in src/parts. Resolve all of them by these rules:",
        "limit takes the value of main, retries takes the value of feature, and tags keeps the entries of both sides, those",
        "of main first. Leave no conflict marker, change nothing else, and stage the files. Do not commit. Then check your",
        "work with: tsc-rs --noEmit -p tsconfig.json && bun src/check.ts",
    ].join(" "),
    setup(dir) {
        const all = (make: (name: string, index: number) => string): Files =>
            Object.fromEntries(PARTS.map((name, index) => [`src/parts/${name}.ts`, make(name, index)]));
        start(dir, {
            ...all((name) => part(name, 10, [], 1)),
            "src/check.ts": `${PARTS.map((name) => `import { ${name} } from "./parts/${name}";`).join("\n")}\n\nconsole.log(JSON.stringify([${PARTS.join(", ")}]));\n`,
        });
        git(dir, "switch", "-qc", "feature");
        commit(
            dir,
            all((name, index) => part(name, 30 + index, [`${name}-new`, "fast"], 5 + index)),
            "feature"
        );
        git(dir, "switch", "-q", "main");
        commit(
            dir,
            all((name, index) => part(name, 20 + index, [`${name}-old`], 2)),
            "main"
        );
        git(dir, "merge", "feature");
        writeFileSync(join(dir, ".git", "eval-head"), gitOutput(dir, "rev-parse", "HEAD"));
    },
    faults(dir) {
        const unmerged = gitOutput(dir, "ls-files", "-u");
        return [
            ...(unmerged === "" ? [] : ["the index still has unmerged entries"]),
            ...(gitOutput(dir, "rev-parse", "HEAD") === read(dir, ".git/eval-head") ? [] : ["it committed"]),
            ...PARTS.flatMap((name, index) => {
                const file = `src/parts/${name}.ts`;
                const merge = part(name, 20 + index, [`${name}-old`, `${name}-new`, "fast"], 5 + index);
                return read(dir, file) === merge && gitOutput(dir, "show", `:${file}`) === merge
                    ? []
                    : [`${name}.ts is not the expected merge, on disk and staged`];
            }),
        ];
    },
    solve(dir) {
        PARTS.forEach((name, index) => {
            const file = `src/parts/${name}.ts`;
            put(dir, { [file]: part(name, 20 + index, [`${name}-old`, `${name}-new`, "fast"], 5 + index) });
            git(dir, "add", file);
        });
    },
};

export const TASKS: readonly EvalTask[] = [
    renameTask,
    moveTask,
    conflictTask,
    CALL_TASKS.importAdd,
    CALL_TASKS.typeToValue,
    BODY_TASKS.whitespace,
    BODY_TASKS.bodyByName,
    BODY_TASKS.docOnly,
    BODY_TASKS.insertAboveDoc,
    CALL_TASKS.parameter,
    TEXT_TASKS.markdownAppend,
    TEXT_TASKS.markdownSection,
    BODY_TASKS.ambiguous,
    BODY_TASKS.dirty,
    BODY_TASKS.staleQuote,
    TEXT_TASKS.region,
    FILE_TASKS.splitFile,
    FILE_TASKS.swiftMove,
    FILE_TASKS.generated,
    TEXT_TASKS.commentSweep,
    ...HOOP_TASKS,
];
