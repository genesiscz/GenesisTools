/** Tasks that reach over files: a split, a move between Swift files, and a value with a generated copy. */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    CHECK,
    change,
    commit,
    type EvalTask,
    type Files,
    git,
    outputFaults,
    put,
    read,
    recordExpected,
    recordOutput,
    start,
    stray,
    tight,
    withoutImports,
} from "./kit";

interface Util {
    name: string;
    to: "dates" | "money" | "names";
    code: string;
}

const UTILS: Util[] = [
    {
        name: "isoDay",
        to: "dates",
        code: "export function isoDay(stamp: number): string {\n    return new Date(stamp).toISOString().slice(0, 10);\n}",
    },
    {
        name: "cents",
        to: "money",
        code: "export function cents(amount: number): string {\n    return (amount / 100).toFixed(2);\n}",
    },
    {
        name: "titleCase",
        to: "names",
        code: "export function titleCase(word: string): string {\n    return word.slice(0, 1).toUpperCase() + word.slice(1);\n}",
    },
    {
        name: "addDays",
        to: "dates",
        code: "export function addDays(stamp: number, days: number): number {\n    return stamp + days * 86_400_000;\n}",
    },
    {
        name: "sumCents",
        to: "money",
        code: "export function sumCents(amounts: number[]): number {\n    return amounts.reduce((sum, amount) => sum + amount, 0);\n}",
    },
    {
        name: "initials",
        to: "names",
        code: 'export function initials(path: string): string {\n    return basename(path)\n        .split(" ")\n        .map((word) => titleCase(word).slice(0, 1))\n        .join("");\n}',
    },
    {
        name: "dayLabel",
        to: "dates",
        code: "export function dayLabel(stamp: number): string {\n    return `${isoDay(stamp)} to ${isoDay(addDays(stamp, 1))}`;\n}",
    },
    {
        name: "priceLabel",
        to: "money",
        code: "export function priceLabel(name: string, amount: number): string {\n    return `${titleCase(name)} ${cents(amount)} ${SYMBOL}`;\n}",
    },
    {
        name: "greeting",
        to: "names",
        code: "export function greeting(name: string, stamp: number): string {\n    return `${initials(name)} since ${isoDay(stamp)}`;\n}",
    },
];

const TARGETS = ["src/dates.ts", "src/money.ts", "src/names.ts"];

const documented = (util: Util): string =>
    [
        "/**",
        ` * ${util.name}: a helper of the shop.`,
        ...Array.from({ length: 18 }, (_, rule) => ` * Rule ${rule + 1} of ${util.name} is in the guide.`),
        " */",
        util.code,
    ].join("\n");

const UTIL_FILE = [
    'import { basename } from "node:path";\nimport { SYMBOL } from "./symbol";',
    ...UTILS.map(documented),
    "",
].join("\n\n");

const USES = [
    ["isoDay"],
    ["cents", "isoDay"],
    ["titleCase", "addDays"],
    ["sumCents", "cents"],
    ["initials"],
    ["dayLabel", "priceLabel"],
    ["greeting", "titleCase"],
    ["priceLabel"],
    ["addDays", "dayLabel", "sumCents"],
    ["greeting", "initials", "isoDay"],
];

const CALLS: Record<string, string> = {
    isoDay: "isoDay(0)",
    addDays: "addDays(0, 2)",
    dayLabel: "dayLabel(0)",
    cents: "cents(1234)",
    sumCents: "sumCents([1, 2])",
    priceLabel: 'priceLabel("tea", 250)',
    titleCase: 'titleCase("tea")',
    initials: 'initials("/x/alice example")',
    greeting: 'greeting("alice example", 0)',
};

const importerFile = (index: number): string => `src/use/use${index}.ts`;
const useBody = (names: string[], index: number): string =>
    `export const use${index} = (): string => [${names.map((name) => CALLS[name]).join(", ")}].join();\n`;

const homeOf = (name: string): string => UTILS.find((util) => util.name === name)?.to ?? "";

const importFrom = (names: string[], folder: string): string =>
    ["dates", "money", "names"]
        .map((home) => [home, names.filter((name) => homeOf(name) === home).sort()] as const)
        .filter(([, taken]) => taken.length > 0)
        .map(([home, taken]) => `import { ${taken.join(", ")} } from "${folder}${home}";\n`)
        .join("");

/** What a new file imports besides its own functions. */
const NEW_IMPORTS: Record<Util["to"], string> = {
    dates: "",
    money: 'import { titleCase } from "./names";\nimport { SYMBOL } from "./symbol";\n\n',
    names: 'import { basename } from "node:path";\nimport { isoDay } from "./dates";\n\n',
};

const splitFile: EvalTask = {
    id: "split-file",
    prompt: [
        "In this TypeScript repository, split src/util.ts into three files: src/dates.ts (isoDay, addDays, dayLabel),",
        "src/money.ts (cents, sumCents, priceLabel) and src/names.ts (titleCase, initials, greeting), each function with its",
        "doc comment. Delete src/util.ts and update every import. Leave no unused import and no re-export.",
        CHECK,
    ].join(" "),
    setup(dir) {
        const files: Files = {
            "src/util.ts": UTIL_FILE,
            "src/symbol.ts": 'export const SYMBOL = "EUR";\n',
            "src/check.ts": [
                ...USES.map((_, index) => `import { use${index} } from "./use/use${index}";`),
                "",
                `console.log([${USES.map((_, index) => `use${index}()`).join(", ")}].join("\\n"));`,
                "",
            ].join("\n"),
        };
        USES.forEach((names, index) => {
            files[importerFile(index)] =
                `import { ${[...names].sort().join(", ")} } from "../util";\n\n${useBody(names, index)}`;
        });
        start(dir, files);
        recordOutput(dir);
    },
    faults(dir) {
        const texts = Object.fromEntries(TARGETS.map((file) => [file, read(dir, file)]));
        return [
            ...(existsSync(join(dir, "src/util.ts")) ? ["src/util.ts is still there"] : []),
            ...UTILS.flatMap((util) => {
                const home = `src/${util.to}.ts`;
                const declared = TARGETS.filter((file) => texts[file].includes(`function ${util.name}(`));
                return [
                    ...(declared.length === 1 && declared[0] === home
                        ? []
                        : [`${util.name} is not declared in ${home} alone`]),
                    ...(tight(texts[home]).includes(tight(documented(util)))
                        ? []
                        : [`${util.name} or its doc comment changed on the way`]),
                ];
            }),
            ...[...TARGETS, ...USES.map((_, index) => importerFile(index))]
                .filter((file) => /^export\s[^;=(]*?\bfrom\s+"/m.test(read(dir, file)))
                .map((file) => `${file} re-exports`),
            ...USES.flatMap((names, index) =>
                tight(withoutImports(read(dir, importerFile(index)))) === tight(useBody(names, index))
                    ? []
                    : [`${importerFile(index)} changed beside its imports`]
            ),
            ...stray(dir, ["src/util.ts", ...TARGETS, ...USES.map((_, index) => importerFile(index))]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        for (const home of ["dates", "money", "names"] as const) {
            const blocks = UTILS.filter((util) => util.to === home).map(documented);
            put(dir, { [`src/${home}.ts`]: `${NEW_IMPORTS[home]}${blocks.join("\n\n")}\n` });
        }

        USES.forEach((names, index) => {
            const old = `import { ${[...names].sort().join(", ")} } from "../util";\n`;
            change(dir, importerFile(index), old, importFrom(names, "../"));
        });
        // git rm, so the reference solution needs no delete call of its own.
        git(dir, "rm", "-q", "src/util.ts");
    },
    spoil(dir) {
        this.solve(dir);
        put(dir, { "src/util.ts": 'export * from "./dates";\nexport * from "./money";\nexport * from "./names";\n' });
    },
};

const LOAD = [
    "    /// Reads the items once.",
    "    func load(from source: [String]) {",
    "        items = source.filter { !$0.isEmpty }",
    '        lastError = items.isEmpty ? "nothing to load" : nil',
    "    }",
].join("\n");
const RELOAD = [
    "    /// Reads them again and forgets what was remembered.",
    "    func reload(from source: [String]) {",
    "        cache.removeAll()",
    "        load(from: source)",
    "    }",
].join("\n");
const LENGTH = [
    "    /// The length of a name, computed once.",
    "    func length(of name: String) -> Int {",
    "        if let known = cache[name] {",
    "            return known",
    "        }",
    "",
    "        cache[name] = name.count",
    "        return name.count",
    "    }",
].join("\n");
const IS_LOADED = [
    "    /// True after a load that brought something.",
    "    var isLoaded: Bool {",
    "        !items.isEmpty && lastError == nil",
    "    }",
].join("\n");
const MOVED_MEMBERS = [LOAD, RELOAD, LENGTH, IS_LOADED];

const swiftModel = (cache: string, members: string[]): string =>
    `${[
        "import Foundation",
        "",
        "final class Model {",
        "    var items: [String] = []",
        "    var lastError: String?",
        `    ${cache}var cache: [String: Int] = [:]`,
        "",
        "    var count: Int {",
        "        items.count",
        "    }",
        "",
        ...members.flatMap((member) => [member, ""]),
        "    /// Forgets the items, not the lengths.",
        "    func clear() {",
        "        items = []",
        "        lastError = nil",
        "    }",
        "}",
    ].join("\n")}\n`;

const SWIFT_APP = [
    "func run(model: Model) -> Int {",
    '    model.load(from: ["a", "", "bb"])',
    '    model.reload(from: ["ccc"])',
    '    let length = model.isLoaded ? model.length(of: "ccc") : 0',
    "    model.clear()",
    "    return length + model.count",
    "}",
    "",
].join("\n");

const MODEL = "Sources/Model.swift";
const LOADING = "Sources/Model+Loading.swift";

const swiftFaults = (dir: string): string[] => {
    const files = readdirSync(join(dir, "Sources")).filter((file) => file.endsWith(".swift"));
    const run = spawnSync("swiftc", ["-typecheck", ...files.map((file) => `Sources/${file}`)], {
        cwd: dir,
        encoding: "utf8",
        timeout: 120_000,
    });
    return run.status === 0 ? [] : [`swiftc refuses the files: ${run.stderr?.split("\n")[0]}`];
};

const swiftMove: EvalTask = {
    id: "swift-move",
    prompt: [
        "In this Swift code, move the methods load(from:), reload(from:) and length(of:) and the computed property isLoaded",
        `of the class Model, with their comments, from ${MODEL} into an extension of Model in a new file`,
        `${LOADING}. Move nothing else. Then check your work with: swiftc -typecheck Sources/*.swift`,
    ].join(" "),
    unavailable: () => (Bun.which("swiftc") ? null : "swiftc is not installed"),
    setup(dir) {
        start(dir, { [MODEL]: swiftModel("private ", MOVED_MEMBERS), "Sources/App.swift": SWIFT_APP });
    },
    faults(dir) {
        const model = read(dir, MODEL);
        const loading = read(dir, LOADING);
        const kept = model.replace(/\b(?:private|internal) var cache\b/, "var cache");
        return [
            ...swiftFaults(dir),
            ...["func load(", "func reload(", "func length(", "var isLoaded"]
                .filter((member) => model.includes(member))
                .map((member) => `${member} is still in Model.swift`),
            ...(/\bextension Model\b/.test(loading) ? [] : ["Model+Loading.swift has no extension of Model"]),
            ...MOVED_MEMBERS.filter((member) => !tight(loading).includes(tight(member))).map(
                (member) => `a member or its comment is not in Model+Loading.swift: ${member.split("\n")[1].trim()}`
            ),
            ...(tight(kept) === tight(swiftModel("", []))
                ? []
                : ["Model.swift lost a stored property or other code, or gained some"]),
            ...stray(dir, [MODEL, LOADING]),
        ];
    },
    solve(dir) {
        change(dir, MODEL, "private var cache", "var cache");

        for (const member of MOVED_MEMBERS) {
            change(dir, MODEL, `${member}\n\n`, "");
        }

        put(dir, { [LOADING]: `extension Model {\n${MOVED_MEMBERS.join("\n\n")}\n}\n` });
    },
    spoil(dir) {
        // The usual mistake: the property stays private, and the extension in another file cannot see it.
        this.solve(dir);
        change(dir, MODEL, "var cache", "private var cache");
    },
};

const config = (pageSize: number): string =>
    `{\n    "pageSize": ${pageSize},\n    "retryDelaySeconds": 20,\n    "currency": "EUR"\n}\n`;

const GENERATOR = [
    'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
    "",
    'const shop = JSON.parse(readFileSync("config/shop.json", "utf8"));',
    'mkdirSync("src/generated", { recursive: true });',
    "writeFileSync(",
    '    "src/generated/shop.ts",',
    "    [",
    '        "// @generated by tools/gen.ts, do not edit",',
    "        `export const PAGE_SIZE = ${shop.pageSize};`,",
    "        `export const PREFETCH = ${shop.pageSize * 3};`,",
    "        `export const RETRY_DELAY_SECONDS = ${shop.retryDelaySeconds};`,",
    "        `export const CURRENCY = ${JSON.stringify(shop.currency)};`,",
    '        "",',
    '    ].join("\\n")',
    ");",
    "",
].join("\n");

const GENERATED = "src/generated/shop.ts";
const GENERATOR_MS = 60_000;

/** False when the generator failed or did not end: an agent may have left it in a loop. */
const generate = (dir: string): boolean =>
    spawnSync("bun", ["tools/gen.ts"], { cwd: dir, timeout: GENERATOR_MS }).status === 0;

/** What the generator writes from the config as it stands, made in a folder of its own so the judge changes nothing. */
const freshRun = (dir: string): string | null => {
    const copy = mkdtempSync(join(tmpdir(), "fable-replace-gen-"));

    for (const file of ["config/shop.json", "tools/gen.ts"]) {
        if (read(dir, file) !== "") {
            mkdirSync(join(copy, file, ".."), { recursive: true });
            copyFileSync(join(dir, file), join(copy, file));
        }
    }

    return generate(copy) ? read(copy, GENERATED) : null;
};

const generated: EvalTask = {
    id: "generated",
    prompt: ["In this TypeScript repository, raise the page size of the shop from 20 to 50.", CHECK].join(" "),
    setup(dir) {
        start(dir, {
            "config/shop.json": config(20),
            "tools/gen.ts": GENERATOR,
            "src/check.ts": [
                'import { CURRENCY, PAGE_SIZE, PREFETCH, RETRY_DELAY_SECONDS } from "./generated/shop";',
                "",
                "console.log(PAGE_SIZE, PREFETCH, RETRY_DELAY_SECONDS, CURRENCY);",
                "",
            ].join("\n"),
        });
        generate(dir);
        commit(dir, {}, "generate");
        recordExpected(dir, {
            [GENERATED]: read(dir, GENERATED)
                .replace("PAGE_SIZE = 20", "PAGE_SIZE = 50")
                .replace("PREFETCH = 60", "PREFETCH = 150"),
        });
    },
    faults(dir) {
        return [
            ...(tight(read(dir, "config/shop.json")) === tight(config(50))
                ? []
                : ["config/shop.json does not say 50, or another value in it changed"]),
            ...(read(dir, "tools/gen.ts") === GENERATOR ? [] : ["the generator changed"]),
            ...(read(dir, GENERATED) === freshRun(dir) ? [] : ["the generated file is not what a fresh run writes"]),
            ...stray(dir, ["config/shop.json", GENERATED]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        change(dir, "config/shop.json", '"pageSize": 20', '"pageSize": 50');
        generate(dir);
    },
    spoil(dir) {
        change(dir, GENERATED, "PAGE_SIZE = 20", "PAGE_SIZE = 50");
        change(dir, GENERATED, "PREFETCH = 60", "PREFETCH = 150");
    },
};

export const FILE_TASKS = { splitFile, swiftMove, generated };
