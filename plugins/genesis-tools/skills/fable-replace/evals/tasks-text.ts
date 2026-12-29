/** Tasks on text between headings, markers and comment signs, where a look-alike stands close to the target. */
import {
    CHECK,
    change,
    differing,
    type EvalTask,
    type Files,
    noBlank,
    outputFaults,
    put,
    read,
    recordExpected,
    recordOutput,
    start,
    stray,
} from "./kit";

const STAMP = "- 2026-12-29 14:00 reviewed by Alice";

/** Each plan is cut where the line has to go: at the end of the real State section. */
const PLANS: Record<string, [string, string]> = {
    "plans/billing.md": [
        "# Billing\n\n## Goal\nOne invoice a month.\n\n## State\n- drafted\n",
        "\n## Risks\n- none yet\n",
    ],
    "plans/search.md": [
        "# Search\n\n## Format\nA plan looks like this:\n\n```markdown\n## State\n- what is done\n```\n\n## State\n- index built\n",
        "\n## Next\n- ranking\n",
    ],
    "plans/export.md": [
        "# Export\n\n## State\n- csv works\n\n### Blocked\n- pdf needs a font\n\n### Done\n- csv\n",
        "\n## Notes\nAsk Bob.\n",
    ],
    "plans/login.md": ["# Login\n\n## Goal\nNo password.\n\n## State\n- link by mail\n- expiry set\n", ""],
    "plans/sync.md": [
        "# Sync\n\n## State\n- the server answers with:\n\n```\n## Result\nok\n```\n\n- retries added\n",
        "\n## Later\n- conflicts\n",
    ],
    "plans/theme.md": [
        "# Theme\n\n## State\n- dark colours picked\n",
        "\n## State of the art\nOthers follow the system.\n",
    ],
};

const PLANS_EXPECTED: Files = Object.fromEntries(
    Object.entries(PLANS).map(([file, [before, after]]) => [file, `${before}${STAMP}\n${after}`])
);

const markdownAppend: EvalTask = {
    id: "markdown-append",
    prompt: [
        `In this repository, append the line "${STAMP}" at the end of the section "## State" in each of the six files in`,
        "plans/. Change nothing else.",
    ].join(" "),
    setup(dir) {
        start(dir, Object.fromEntries(Object.entries(PLANS).map(([file, parts]) => [file, parts.join("")])));
    },
    faults(dir) {
        return [...differing(dir, PLANS_EXPECTED, noBlank), ...stray(dir, Object.keys(PLANS))];
    },
    solve(dir) {
        for (const [file, [before, after]] of Object.entries(PLANS)) {
            change(dir, file, `${before}${after}`, `${before}${STAMP}\n${after}`);
        }
    },
    spoil(dir) {
        this.solve(dir);
        // The usual mistake: the first "## State" of the file is the one inside the code fence.
        const [before, after] = PLANS["plans/search.md"];
        put(dir, {
            "plans/search.md": `${before}${after}`.replace("- what is done\n", `- what is done\n${STAMP}\n`),
        });
    },
};

const options = (lines: string[]): string => `### Options\n\n${lines.join("\n")}\n`;
const OLD_SERVE = ["- `--port`: where to listen", "- `--watch`: reload on change"];
const NEW_SERVE = [
    "- `--port <n>`: the port, 3000 without it",
    "- `--host <name>`: the interface, localhost without it",
    "- `--open`: open the browser",
];

const readme = (serve: string[]): string =>
    [
        "# shop\n",
        "## Build\n\nMakes the bundle.\n",
        options(["- `--out`: the folder", "- `--watch`: reload on change"]),
        "## Serve\n\nStarts the server.\n",
        options(serve),
        "### Examples\n\n    shop serve --port 80\n",
        "## Test\n\nRuns the tests.\n",
        options(["- `--bail`: stop at the first failure"]),
    ].join("\n");

const markdownSection: EvalTask = {
    id: "markdown-section",
    prompt: [
        'In this repository, README.md describes the command "serve". Replace what its section "Options" says with these',
        `lines, and change nothing else:\n\n${NEW_SERVE.join("\n")}`,
    ].join(" "),
    setup(dir) {
        start(dir, { "README.md": readme(OLD_SERVE) });
    },
    faults(dir) {
        return [...differing(dir, { "README.md": readme(NEW_SERVE) }, noBlank), ...stray(dir, ["README.md"])];
    },
    solve(dir) {
        change(dir, "README.md", options(OLD_SERVE), options(NEW_SERVE));
    },
};

const FLAGS = ["search", "upload", "avatar", "digest", "invite"];
const JOBS = ["cleanup", "reindex", "mailout", "rollup", "backup"];
const START = "    // legacy:start";
const END = "    // legacy:end";

const regionFile = (name: string, index: number, inside: string[]): string =>
    [
        `export function ${name}(input: number): number {`,
        "    let value = input;",
        `    // Every value starts ${index + 1} higher.`,
        `    value += ${index + 1};`,
        ...inside,
        "    // The rest still counts.",
        "    value *= 2;",
        "    return value;",
        "}",
        "",
    ].join("\n");

const OLD_BLOCK = [START, "    value += 1000;", "    value *= 3;", END];

const regionFiles = (inside: (folder: string) => string[]): Files =>
    Object.fromEntries(
        [
            ["flags", FLAGS],
            ["jobs", JOBS],
        ].flatMap(([folder, names]) =>
            [...names].map((name, index) => [
                `src/${folder as string}/${name}.ts`,
                regionFile(name, index, inside(folder as string)),
            ])
        )
    );

const REGIONS_EXPECTED = regionFiles((folder) => (folder === "jobs" ? [START, END] : []));

const region: EvalTask = {
    id: "region",
    prompt: [
        'In this TypeScript repository, every file in src/flags and src/jobs has a block between the comments "// legacy:start"',
        'and "// legacy:end". Delete the code between them. In src/flags delete the two comments too; in src/jobs keep them.',
        CHECK,
    ].join(" "),
    setup(dir) {
        const all = [...FLAGS.map((name) => ["flags", name]), ...JOBS.map((name) => ["jobs", name])];
        start(dir, {
            ...regionFiles(() => OLD_BLOCK),
            "src/check.ts": [
                ...all.map(([folder, name]) => `import { ${name} } from "./${folder}/${name}";`),
                "",
                `console.log([${all.map(([, name]) => name).join(", ")}].map((each) => each(1)).join());`,
                "",
            ].join("\n"),
        });
        recordExpected(dir, REGIONS_EXPECTED);
    },
    faults(dir) {
        return [
            ...differing(dir, REGIONS_EXPECTED, noBlank),
            ...stray(dir, Object.keys(REGIONS_EXPECTED)),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        const block = `${OLD_BLOCK.join("\n")}\n`;

        for (const file of Object.keys(REGIONS_EXPECTED)) {
            change(dir, file, block, file.startsWith("src/jobs/") ? `${START}\n${END}\n` : "");
        }
    },
    spoil(dir) {
        for (const file of Object.keys(REGIONS_EXPECTED)) {
            change(dir, file, `${OLD_BLOCK.join("\n")}\n`, "");
        }
    },
};

/** A line of a file, or a line that the sweep changes: null when the whole line goes. */
type SweepLine = string | { old: string; now: string | null };

const gone = (old: string): SweepLine => ({ old, now: null });
const cut = (now: string, comment: string): SweepLine => ({ old: `${now} ${comment}`, now });

const SWEPT: Record<string, SweepLine[]> = {
    "src/cart.ts": [
        gone("// TODO(old): drop with the old cart"),
        "export const cartLimit = 20;",
        cut("export const cartStep = 2;", "// TODO(old): was 5"),
        'export const cartHint = "see // TODO(old) in the guide";',
    ],
    "src/mail.ts": [
        "/*",
        " * Sends one mail at a time.",
        gone(" * TODO(old): batch them"),
        " * The order is kept.",
        " */",
        'export const mailFrom = "alice@example.com";',
        "export const mailNote = `TODO(old): ${mailFrom}`;",
    ],
    "src/user.ts": [
        "export function initial(name: string): string {",
        gone("    // TODO(old): handle two words"),
        "    // Names are never empty here.",
        "    return name.slice(0, 1);",
        "}",
    ],
    "src/tax.ts": [
        gone("/* TODO(old): read the rate from the server */"),
        "export const rate = 21;",
        "// TODO(new): a second rate for books",
        cut("export const reduced = 12;", "/* TODO(old): 10 until 2026 */"),
    ],
    "src/log.ts": [
        "export const marks = [",
        cut('    "// TODO(old)",', "// TODO(old): the parser needs it"),
        '    "/* TODO(old): not a comment */",',
        "];",
    ],
    "src/date.ts": [
        "/**",
        " * The day of a time stamp.",
        gone(" * TODO(old): time zones"),
        " */",
        "export const day = (stamp: string): string => stamp.slice(0, 10); // ISO only",
    ],
    "src/url.ts": [
        gone("// TODO(old): https only"),
        gone("// TODO(old): no trailing slash"),
        'export const base = "http://example.com//TODO(old)";',
        cut("export const path = `${base}/a`;", "// TODO(old): encode"),
    ],
    "src/size.ts": [
        "export function sizeLabel(size: number): string {",
        cut('    const unit = size > 999 ? "kB" : "B";', "// TODO(old): MB"),
        gone("    // TODO(old): round"),
        "    return `${size} ${unit} // TODO(old)`;",
        "}",
    ],
};

const sweepText = (lines: SweepLine[], after: boolean): string =>
    `${lines
        .map((line) => (typeof line === "string" ? line : after ? line.now : line.old))
        .filter((line) => line !== null)
        .join("\n")}\n`;

const sweepFiles = (after: boolean): Files =>
    Object.fromEntries(Object.entries(SWEPT).map(([file, lines]) => [file, sweepText(lines, after)]));

const commentSweep: EvalTask = {
    id: "comment-sweep",
    prompt: [
        "In this TypeScript repository, remove every comment that starts with TODO(old) from the files in src: line",
        "comments, trailing comments and lines of a block comment. The same text inside a string or a template literal is",
        "not a comment and stays. Change nothing else.",
        CHECK,
    ].join(" "),
    setup(dir) {
        start(dir, {
            ...sweepFiles(false),
            "src/check.ts": [
                'import { cartHint, cartLimit, cartStep } from "./cart";',
                'import { day } from "./date";',
                'import { marks } from "./log";',
                'import { mailNote } from "./mail";',
                'import { sizeLabel } from "./size";',
                'import { rate, reduced } from "./tax";',
                'import { path } from "./url";',
                'import { initial } from "./user";',
                "",
                'console.log(cartHint, cartLimit, cartStep, day("2026-12-29T10:00"), marks.join(), mailNote);',
                'console.log(sizeLabel(5), rate, reduced, path, initial("bob"));',
                "",
            ].join("\n"),
        });
        recordOutput(dir);
    },
    faults(dir) {
        return [...differing(dir, sweepFiles(true), noBlank), ...stray(dir, Object.keys(SWEPT)), ...outputFaults(dir)];
    },
    solve(dir) {
        for (const [file, lines] of Object.entries(SWEPT)) {
            for (const line of lines) {
                if (typeof line !== "string") {
                    change(dir, file, `${line.old}\n`, line.now === null ? "" : `${line.now}\n`);
                }
            }
        }
    },
    spoil(dir) {
        this.solve(dir);

        // The usual mistake: a pattern that does not know where a string begins.
        for (const file of Object.keys(SWEPT)) {
            put(dir, { [file]: read(dir, file).replace(/\/\/ TODO\(old\)/g, "") });
        }
    },
};

export const TEXT_TASKS = { markdownAppend, markdownSection, region, commentSweep };
