import ts from "typescript";
import { parseSource, stringValue } from "./parse";

/** One `it` or `test` call of a test file. */
export interface TestTitle {
    /** The titles of the `describe` blocks around it, outermost first, then its own, joined with " › ". */
    title: string;
    /** `skipped`: `it.skip`, `xit`, or inside a skipped `describe`. `todo`: `it.todo`. Neither one runs. */
    state: "runs" | "skipped" | "todo";
}

const Suites = new Set(["describe", "fdescribe", "xdescribe"]);
const Cases = new Set(["it", "test", "fit", "xit", "xtest"]);
/** `it.each(table)("title", fn)`: the call that takes the table is not the test. */
const TableCalls = new Set(["each", "for", "skipIf", "runIf"]);
/** What may stand between the name and its call. Any other member (`test.beforeEach`, `test.step`, `test.use`) is no test. */
const Modifiers = new Set([
    "describe",
    "each",
    "for",
    "only",
    "skip",
    "todo",
    "fixme",
    "failing",
    "fails",
    "concurrent",
    "sequential",
    "serial",
    "parallel",
    "skipIf",
    "runIf",
]);

interface Head {
    name: string;
    modifiers: string[];
}

/** `it` with `["skip", "each"]` for the callee of `it.skip.each(table)("title", fn)`; null when the chain does not start at a name. */
function headOf(callee: ts.Expression): Head | null {
    const modifiers: string[] = [];
    let current = callee;

    while (!ts.isIdentifier(current)) {
        if (ts.isPropertyAccessExpression(current)) {
            modifiers.unshift(current.name.text);
            current = current.expression;
        } else if (ts.isCallExpression(current)) {
            current = current.expression;
        } else if (ts.isTaggedTemplateExpression(current)) {
            current = current.tag;
        } else {
            return null;
        }
    }

    return { name: current.text, modifiers };
}

interface TestCall {
    kind: "suite" | "case";
    title: string;
    state: TestTitle["state"];
}

function testCall(call: ts.CallExpression, source: ts.SourceFile): TestCall | null {
    if (ts.isPropertyAccessExpression(call.expression) && TableCalls.has(call.expression.name.text)) {
        return null;
    }

    const head = headOf(call.expression);
    const first = call.arguments[0];

    if (!head || !first || !(Suites.has(head.name) || Cases.has(head.name))) {
        return null;
    }

    if (head.modifiers.some((name) => !Modifiers.has(name))) {
        return null;
    }

    const literal =
        stringValue(first) ?? (ts.isTemplateExpression(first) ? first.getText(source).slice(1, -1) : undefined);
    const disabled = head.modifiers.includes("skip") || head.modifiers.includes("fixme");

    // Playwright's `test.skip(isMobile, "reason")` inside a test skips that test; it is no test of its own. A skipped test with a computed title and a callback is a test.
    if (literal === undefined && disabled && !call.arguments.some((argument) => ts.isFunctionLike(argument))) {
        return null;
    }

    return {
        kind: Suites.has(head.name) || head.modifiers.includes("describe") ? "suite" : "case",
        title: literal ?? `(computed: ${first.getText(source).replace(/\s+/g, " ").slice(0, 80)})`,
        state: head.modifiers.includes("todo") ? "todo" : disabled || head.name.startsWith("x") ? "skipped" : "runs",
    };
}

/**
 * Every `it` and `test` of a test file, in file order, read from the syntax tree: the jest, vitest,
 * bun and Playwright forms, `each` tables included. A file with a syntax error gives the titles the
 * parser still finds.
 */
export function testTitles(path: string, text: string): TestTitle[] {
    const { source } = parseSource(path, text);
    const found: TestTitle[] = [];

    const visit = (node: ts.Node, suites: string[], skipped: boolean): void => {
        const call = ts.isCallExpression(node) ? testCall(node, source) : null;

        if (!call || !ts.isCallExpression(node)) {
            ts.forEachChild(node, (child) => visit(child, suites, skipped));
            return;
        }

        const state = skipped && call.state === "runs" ? "skipped" : call.state;

        if (call.kind === "case") {
            found.push({ title: [...suites, call.title].join(" › "), state });
            return;
        }

        for (const argument of node.arguments) {
            visit(argument, [...suites, call.title], state !== "runs");
        }
    };

    visit(source, [], false);

    return found;
}
