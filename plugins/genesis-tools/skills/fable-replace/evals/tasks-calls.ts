/** Tasks about names: imports to add or to widen, and a parameter to thread through. */
import {
    CHECK,
    change,
    type EvalTask,
    type Files,
    importsOf,
    output,
    outputFaults,
    put,
    read,
    recordOutput,
    start,
    stray,
    tight,
    withoutImports,
} from "./kit";

const MONEY = "../lib/money";

interface View {
    name: string;
    imports: string;
    type: string;
    lead: string;
    amount: string;
}

const VIEWS: View[] = [
    {
        name: "cart",
        imports: 'import { CURRENCY } from "../lib/money";\n',
        type: "number",
        lead: "${CURRENCY} ",
        amount: "amount",
    },
    {
        name: "invoice",
        imports: 'import {\n    CURRENCY,\n    DIVIDER,\n    total,\n} from "../lib/money";\n',
        type: "number",
        lead: "${CURRENCY}${DIVIDER}",
        amount: "total([amount, 5])",
    },
    {
        name: "receipt",
        imports: 'import type { Cents } from "../lib/money";\n',
        type: "Cents",
        lead: "paid ",
        amount: "amount",
    },
    { name: "refund", imports: "", type: "number", lead: "back ", amount: "amount" },
    {
        name: "quote",
        imports: 'import * as money from "../lib/money";\n',
        type: "number",
        lead: "${money.CURRENCY} ",
        amount: "amount",
    },
    {
        name: "tax",
        imports: 'import { DIVIDER, total } from "../lib/money";\n',
        type: "number",
        lead: "tax${DIVIDER}",
        amount: "total([amount, amount])",
    },
    {
        name: "tip",
        imports: 'import { padded } from "../lib/text";\n',
        type: "number",
        lead: '${padded("tip")} ',
        amount: "amount",
    },
    {
        name: "wallet",
        imports: 'import type { Cents } from "../lib/money";\nimport { padded } from "../lib/text";\n',
        type: "Cents",
        lead: '${padded("wallet")} ',
        amount: "amount",
    },
];

const title = (name: string): string => name[0].toUpperCase() + name.slice(1);
const viewFile = (view: View): string => `src/views/${view.name}.ts`;
const viewBody = (view: View, printed: string): string =>
    `export function view${title(view.name)}(amount: ${view.type}): string {\n    return \`${view.lead}\${${printed}}\`;\n}\n`;
const byHand = (view: View): string => `(${view.amount} / 100).toFixed(2)`;

const importAdd: EvalTask = {
    id: "import-add",
    prompt: [
        "In this TypeScript repository, src/lib/money.ts exports formatCents(cents). The files in src/views still format",
        "their amounts by hand with (… / 100).toFixed(2). Use formatCents in all of them. Leave no unused import.",
        CHECK,
    ].join(" "),
    setup(dir) {
        const files: Files = {
            "src/lib/money.ts": [
                "export type Cents = number;",
                'export const CURRENCY = "EUR";',
                'export const DIVIDER = " | ";',
                "export const total = (values: Cents[]): Cents => values.reduce((sum, value) => sum + value, 0);",
                "export const formatCents = (value: Cents): string => (value / 100).toFixed(2);",
                "",
            ].join("\n"),
            "src/lib/text.ts": "export const padded = (text: string): string => text.padStart(8);\n",
            "src/check.ts": [
                ...VIEWS.map((view) => `import { view${title(view.name)} } from "./views/${view.name}";`),
                "",
                `console.log([${VIEWS.map((view) => `view${title(view.name)}(1234)`).join(", ")}].join("\\n"));`,
                "",
            ].join("\n"),
        };

        for (const view of VIEWS) {
            files[viewFile(view)] = `${view.imports}${view.imports ? "\n" : ""}${viewBody(view, byHand(view))}`;
        }

        start(dir, files);
        recordOutput(dir);
    },
    faults(dir) {
        return [
            ...VIEWS.flatMap((view) => {
                const text = read(dir, viewFile(view));
                const body = withoutImports(text).replaceAll("money.formatCents(", "formatCents(");
                const values = importsOf(text, MONEY).filter((line) => !/^import\s+type\s/.test(line));
                return [
                    ...(text.includes("toFixed") ? [`${view.name}.ts still formats by hand`] : []),
                    ...(tight(body) === tight(viewBody(view, `formatCents(${view.amount})`))
                        ? []
                        : [`${view.name}.ts does not print with formatCents, or other code in it changed`]),
                    ...(values.length > 1 ? [`${view.name}.ts imports from ${MONEY} twice`] : []),
                ];
            }),
            ...stray(dir, VIEWS.map(viewFile)),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        const imports: Record<string, [string, string]> = {
            cart: ["{ CURRENCY }", "{ CURRENCY, formatCents }"],
            invoice: ["    DIVIDER,\n", "    DIVIDER,\n    formatCents,\n"],
            receipt: ["import type { Cents }", "import { type Cents, formatCents }"],
            tax: ["{ DIVIDER, total }", "{ DIVIDER, formatCents, total }"],
            wallet: ["import type { Cents }", "import { type Cents, formatCents }"],
        };

        for (const view of VIEWS) {
            const call = view.name === "quote" ? "money.formatCents" : "formatCents";
            change(dir, viewFile(view), byHand(view), `${call}(${view.amount})`);

            const edit = imports[view.name];
            if (edit) {
                change(dir, viewFile(view), edit[0], edit[1]);
            } else if (view.name !== "quote") {
                put(dir, { [viewFile(view)]: `import { formatCents } from "${MONEY}";\n${read(dir, viewFile(view))}` });
            }
        }
    },
};

interface Rule {
    name: string;
    head: string;
    imports: string;
    solved: string;
    cents: string;
    currency: string;
}

const RULES: Rule[] = [
    {
        name: "shipping",
        imports: 'import type { Money } from "../money";\n',
        solved: 'import { Money } from "../money";\n',
        head: "export function shipping(weight: number): Money {",
        cents: "weight * 90",
        currency: '"EUR"',
    },
    {
        name: "discount",
        imports: 'import type { Currency, Money } from "../money";\n',
        solved: 'import { type Currency, Money } from "../money";\n',
        head: "export function discount(weight: number, currency: Currency): Money {",
        cents: "-weight",
        currency: "currency",
    },
    {
        name: "deposit",
        imports: 'import type {\n    Currency,\n    Money,\n} from "../money";\n',
        solved: 'import type { Currency } from "../money";\nimport { Money } from "../money";\n',
        head: "export function deposit(weight: number, currency: Currency): Money {",
        cents: "weight + 200",
        currency: "currency",
    },
    {
        name: "penalty",
        imports: 'import type { Money } from "../money";\nimport { LATE } from "./rates";\n',
        solved: 'import { Money } from "../money";\nimport { LATE } from "./rates";\n',
        head: "export function penalty(weight: number): Money {",
        cents: "weight * LATE",
        currency: '"CZK"',
    },
];

const ruleFile = (rule: Rule): string => `src/rules/${rule.name}.ts`;
const literal = (rule: Rule): string => `{ cents: ${rule.cents}, currency: ${rule.currency} }`;
const constructed = (rule: Rule): string => `new Money(${rule.cents}, ${rule.currency})`;
const ruleBody = (rule: Rule, value: string): string => `${rule.head}\n    return ${value};\n}\n`;

const typeToValue: EvalTask = {
    id: "import-type-to-value",
    prompt: [
        "In this TypeScript repository, the functions in src/rules build a Money as an object literal. Build it with",
        "new Money(cents, currency), the class of src/money.ts, instead.",
        CHECK,
    ].join(" "),
    setup(dir) {
        const files: Files = {
            "src/money.ts": [
                'export type Currency = "EUR" | "CZK";',
                "",
                "/** An amount in cents. */",
                "export class Money {",
                "    constructor(",
                "        readonly cents: number,",
                "        readonly currency: Currency",
                "    ) {}",
                "}",
                "",
            ].join("\n"),
            "src/report.ts":
                'import type { Money } from "./money";\n\nexport const line = (money: Money): string => `${money.cents} ${money.currency}`;\n',
            "src/rules/rates.ts": "export const LATE = 15;\n",
            "src/check.ts": [
                'import { line } from "./report";',
                ...RULES.map((rule) => `import { ${rule.name} } from "./rules/${rule.name}";`),
                "",
                'console.log([shipping(3), discount(4, "CZK"), deposit(5, "EUR"), penalty(6)].map(line).join("\\n"));',
                "",
            ].join("\n"),
        };

        for (const rule of RULES) {
            files[ruleFile(rule)] = `${rule.imports}\n${ruleBody(rule, literal(rule))}`;
        }

        start(dir, files);
        recordOutput(dir);
    },
    faults(dir) {
        return [
            ...RULES.flatMap((rule) => {
                const text = read(dir, ruleFile(rule));
                const imports = importsOf(text, "../money");
                const asType = imports.some(
                    (line) => /\bMoney\b/.test(line) && (/^import\s+type\s/.test(line) || /\btype\s+Money\b/.test(line))
                );
                return [
                    ...(tight(withoutImports(text)) === tight(ruleBody(rule, constructed(rule)))
                        ? []
                        : [`${rule.name}.ts does not build with new Money, or other code in it changed`]),
                    ...(asType ? [`${rule.name}.ts still imports Money as a type only`] : []),
                    ...(imports.join(" ").match(/\bMoney\b/g)?.length === 1
                        ? []
                        : [`${rule.name}.ts does not import Money exactly once`]),
                ];
            }),
            ...stray(dir, RULES.map(ruleFile)),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        for (const rule of RULES) {
            change(dir, ruleFile(rule), rule.imports, rule.solved);
            change(dir, ruleFile(rule), literal(rule), constructed(rule));
        }
    },
};

const PARSE = [
    "/** One field per separator. */",
    "export function parseRow(line: string): string[] {",
    '    return line.split(";");',
    "}",
    "",
    "/** Like parseRow, without the spaces around a field. */",
    "export function parseRowLoose(line: string): string[] {",
    '    return line.split(";").map((field) => field.trim());',
    "}",
    "",
    "/** Every line as a row. */",
    "export function parseRows(lines: string[]): string[][] {",
    "    return lines.map((line) => parseRow(line));",
    "}",
    "",
    "/** A whole text, one row per line, empty lines left out. */",
    "export function parse(text: string): string[][] {",
    '    return parseRows(text.split("\\n").filter((line) => line !== ""));',
    "}",
    "",
].join("\n");

const OPTIONS = "export interface Options {\n    separator?: string;\n}\n";

/** Calls every function with its own separator; preview's header call has to stay at ";". */
const PROBE = [
    'import { parse, parseRow, parseRowLoose, parseRows } from "./src/parse";',
    'import { importOrders } from "./src/orders";',
    'import { importStock } from "./src/stock";',
    'import { preview } from "./src/preview";',
    'const options = { separator: "|" };',
    'console.log(JSON.stringify([parse("a|b", "|"), parseRow("a|b", "|"), parseRowLoose(" a | b ", "|"), parseRows(["a|b"], "|"), importOrders("a|b", options), importStock(["a|b"], options), preview("h;i", "c| d", options)]));',
].join("\n");

const PROBED = '[[["a","b"]],["a","b"],["a","b"],[["a","b"]],[["a","b"]],[["a","b"]],[["h","i"],["c","d"]]]\n';

const parameter: EvalTask = {
    id: "parameter",
    prompt: [
        "In this TypeScript repository, add an optional last parameter separator?: string to parse, parseRow, parseRows and",
        'parseRowLoose in src/parse.ts. Without it they split at ";" as today, and each passes it on to the ones it calls.',
        "Then pass options.separator at exactly these calls: parse in importOrders (src/orders.ts), parseRows in importStock",
        "(src/stock.ts), parseRowLoose in preview (src/preview.ts). Change no other call.",
        CHECK,
    ].join(" "),
    setup(dir) {
        start(dir, {
            "src/parse.ts": PARSE,
            "src/options.ts": OPTIONS,
            "src/orders.ts": [
                'import type { Options } from "./options";',
                'import { parse } from "./parse";',
                "",
                "export function importOrders(text: string, options: Options): string[][] {",
                '    return options.separator === "" ? [] : parse(text);',
                "}",
                "",
            ].join("\n"),
            "src/stock.ts": [
                'import type { Options } from "./options";',
                'import { parseRows } from "./parse";',
                "",
                "export function importStock(lines: string[], options: Options): string[][] {",
                '    return options.separator === "" ? [] : parseRows(lines);',
                "}",
                "",
            ].join("\n"),
            "src/preview.ts": [
                'import type { Options } from "./options";',
                'import { parseRow, parseRowLoose } from "./parse";',
                "",
                "/** The header of a file is always split at the semicolon. */",
                "export function preview(header: string, first: string, options: Options): string[][] {",
                '    const row = options.separator === "" ? [] : parseRowLoose(first);',
                "    return [parseRow(header), row];",
                "}",
                "",
            ].join("\n"),
            "src/audit.ts": [
                'import { parse, parseRow } from "./parse";',
                "",
                "export const audit = (text: string): number => parse(text).length + parseRow(text).length;",
                "",
            ].join("\n"),
            "src/check.ts": [
                'import { audit } from "./audit";',
                'import { importOrders } from "./orders";',
                'import { preview } from "./preview";',
                'import { importStock } from "./stock";',
                "",
                'console.log(JSON.stringify([audit("a;b\\nc"), importOrders("a;b", {}), importStock(["c;d"], {}), preview("e;f", " g ; h ", {})]));',
                "",
            ].join("\n"),
        });
        recordOutput(dir);
    },
    faults(dir) {
        const parse = read(dir, "src/parse.ts");
        const comments = PARSE.split("\n").filter((line) => line.startsWith("/**"));
        return [
            ...(output(dir, ["-e", PROBE]) === PROBED
                ? []
                : ["a separator is not passed through, or a call that had to stay changed"]),
            ...(comments.every((comment) => parse.includes(comment)) ? [] : ["a doc comment of parse.ts is lost"]),
            ...stray(dir, ["src/parse.ts", "src/orders.ts", "src/stock.ts", "src/preview.ts"]),
            ...outputFaults(dir),
        ];
    },
    solve(dir) {
        const file = "src/parse.ts";
        change(dir, file, "parseRow(line: string)", "parseRow(line: string, separator?: string)");
        change(dir, file, "parseRowLoose(line: string)", "parseRowLoose(line: string, separator?: string)");
        change(dir, file, "parseRows(lines: string[])", "parseRows(lines: string[], separator?: string)");
        change(dir, file, "parse(text: string)", "parse(text: string, separator?: string)");
        put(dir, { [file]: read(dir, file).replaceAll('line.split(";")', 'line.split(separator ?? ";")') });
        change(dir, file, "parseRow(line))", "parseRow(line, separator))");
        change(dir, file, '(line) => line !== ""));', '(line) => line !== ""), separator);');
        change(dir, "src/orders.ts", "parse(text)", "parse(text, options.separator)");
        change(dir, "src/stock.ts", "parseRows(lines)", "parseRows(lines, options.separator)");
        change(dir, "src/preview.ts", "parseRowLoose(first)", "parseRowLoose(first, options.separator)");
    },
};

export const CALL_TASKS = { importAdd, typeToValue, parameter };
