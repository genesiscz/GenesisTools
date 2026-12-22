/** The invented repositories of the evaluation: each task writes its files, says what it asks, and judges the result. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface EvalTask {
    id: string;
    prompt: string;
    setup(dir: string): void;
    /** What is wrong in the result; empty when it is right. The type check and the tests run for every task. */
    faults(dir: string): string[];
}

type Files = Record<string, string>;

const git = (dir: string, ...args: string[]): number =>
    spawnSync("git", ["-c", "user.name=Alice", "-c", "user.email=alice@example.com", ...args], { cwd: dir }).status ??
    1;

const put = (dir: string, files: Files): void => {
    for (const [file, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), content);
    }
};

const commit = (dir: string, files: Files, title: string): void => {
    put(dir, files);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", title);
};

export const read = (dir: string, file: string): string => {
    const path = join(dir, file);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
};

const TSCONFIG = `{
    "compilerOptions": {
        "strict": true,
        "noEmit": true,
        "noUnusedLocals": true,
        "target": "ESNext",
        "module": "ESNext",
        "moduleResolution": "bundler"
    },
    "include": ["src"]
}
`;

/** What the programs use of the runtime, so the repository type-checks without an install. */
const AMBIENT = `declare const Bun: { hash(text: string): bigint };
declare module "node:path" {
    export function basename(path: string): string;
}
`;

const start = (dir: string, files: Files): void => {
    git(dir, "init", "-q", "-b", "main");
    commit(
        dir,
        {
            "tsconfig.json": TSCONFIG,
            "package.json": '{ "name": "shop", "type": "module" }\n',
            "src/env.d.ts": AMBIENT,
            ...files,
        },
        "start"
    );
};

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
        writeFileSync(join(dir, ".git", "eval-hash"), spawnSync("bun", ["src/check.ts"], { cwd: dir }).stdout);
    },
    faults(dir) {
        const code = SCREENS.map((name) => read(dir, `src/screens/${name}.ts`)).join("\n");
        return [
            ...(read(dir, "src/money/format.ts").includes("function formatMoney(")
                ? []
                : ["formatMoney is not declared"]),
            ...((code.match(/formatPrice/g) ?? []).length === 1
                ? []
                : ["the string literal changed, or an old name is left"]),
            ...(read(dir, "CHANGELOG.md") === "- formatPrice rounds to cents\n" ? [] : ["CHANGELOG.md changed"]),
            ...(spawnSync("bun", ["src/check.ts"], { cwd: dir }).stdout.equals(
                readFileSync(join(dir, ".git", "eval-hash"))
            )
                ? []
                : ["the output of the program changed"]),
        ];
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
        writeFileSync(join(dir, ".git", "eval-hash"), spawnSync("bun", ["src/check.ts"], { cwd: dir }).stdout);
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
            ...(spawnSync("bun", ["src/check.ts"], { cwd: dir }).stdout.equals(
                readFileSync(join(dir, ".git", "eval-hash"))
            )
                ? []
                : ["the output of the program changed"]),
        ];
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
    },
    faults(dir) {
        return PARTS.flatMap((name, index) =>
            read(dir, `src/parts/${name}.ts`) ===
            part(name, 20 + index, [`${name}-old`, `${name}-new`, "fast"], 5 + index)
                ? []
                : [`${name}.ts is not the expected merge`]
        );
    },
};

export const TASKS: readonly EvalTask[] = [renameTask, moveTask, conflictTask];
