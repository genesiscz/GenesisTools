/**
 * fable-replace — THE DECLARATIONS OF A TYPESCRIPT FILE with the span of each part, from the compiler's syntax tree. One
 * parse, no program and no types. Named: functions, classes, interfaces, types, enums, namespaces and variables at the
 * top level or inside of each other, the members of classes, and the functions of an object literal.
 */

import type * as TS from "typescript";
import type { NamedDeclaration } from "./places-code";

const scriptKind = (ts: typeof TS, file: string): TS.ScriptKind => {
    if (/\.tsx$/i.test(file)) {
        return ts.ScriptKind.TSX;
    }

    return /\.[cm]?jsx?$/i.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
};

export const tsDeclarations = (ts: typeof TS, text: string, file: string): NamedDeclaration[] => {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(ts, file));
    const found: NamedDeclaration[] = [];
    const trimmed = (end: number): number => text.slice(0, end).trimEnd().length;

    /** The first modifier or keyword, below the decorators. */
    const startOf = (node: TS.Node): number => {
        const decorators = ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [];
        const last = decorators[decorators.length - 1];
        return last === undefined
            ? node.getStart(source)
            : last.end + (/^\s*/.exec(text.slice(last.end))?.[0].length ?? 0);
    };

    const paramsOf = (fn: TS.SignatureDeclaration): NamedDeclaration["params"] => {
        // The parentheses of the function itself. In `(x => x + 1)` the ones around it are not its parameter list.
        const children = fn.getChildren(source);
        const open = children.find((child) => child.kind === ts.SyntaxKind.OpenParenToken);
        const close = children.find((child) => child.kind === ts.SyntaxKind.CloseParenToken);
        return open === undefined || close === undefined ? undefined : { from: open.end, to: close.getStart(source) };
    };

    const push = (
        node: TS.Node,
        {
            name,
            scope,
            kind,
            fn,
            block,
        }: {
            name: string;
            scope: string;
            kind: string;
            fn?: TS.SignatureDeclaration & { body?: TS.Node };
            /** The offsets between the braces of something that is no function. */
            block?: { from: number; to: number };
        },
        signatureEnd?: number
    ): string => {
        const start = startOf(node);
        const path = scope === "" ? name : `${scope}.${name}`;
        let body: NamedDeclaration["body"];
        let header = signatureEnd ?? trimmed(node.end);
        if (fn?.body !== undefined) {
            const from = fn.body.getStart(source);
            const expression = !ts.isBlock(fn.body);
            body = expression
                ? { from, to: fn.body.end, expression }
                : { from: from + 1, to: fn.body.end - 1, expression };
            header = trimmed(ts.isArrowFunction(fn) ? fn.equalsGreaterThanToken.getStart(source) : from);
        } else if (block !== undefined) {
            body = { ...block, expression: false };
            header = trimmed(block.from - 1);
        }

        const params = fn === undefined ? undefined : paramsOf(fn);
        found.push({
            name,
            path,
            kind,
            start,
            outer: node.getStart(source),
            signatureEnd: text[header - 1] === ";" ? header - 1 : header,
            ...(params === undefined ? {} : { params }),
            ...(body === undefined ? {} : { body }),
            end: node.end,
        });
        return path;
    };

    const functionOf = (value: TS.Expression | undefined): (TS.ArrowFunction | TS.FunctionExpression) | undefined => {
        let inner = value;
        while (
            inner !== undefined &&
            (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner))
        ) {
            inner = inner.expression;
        }

        return inner !== undefined && (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) ? inner : undefined;
    };

    const nameOf = (name: TS.PropertyName | TS.BindingName | undefined): string | null => {
        if (name === undefined) {
            return null;
        }

        return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name) ? name.text : null;
    };

    const braces = (members: TS.NodeArray<TS.Node>, node: TS.Node): { from: number; to: number } => ({
        from: members.pos,
        to: node.end - 1,
    });

    const visitObject = (value: TS.Expression | undefined, scope: string): void => {
        if (value === undefined || !ts.isObjectLiteralExpression(value)) {
            return;
        }

        for (const property of value.properties) {
            const name = nameOf(property.name);
            if (name === null) {
                continue;
            }

            if (ts.isMethodDeclaration(property)) {
                push(property, { name, scope, kind: "method", fn: property });
                found[found.length - 1].listed = true;
            } else if (ts.isPropertyAssignment(property)) {
                const fn = functionOf(property.initializer);
                const path = push(property, { name, scope, kind: "property", fn }, property.name.end);
                found[found.length - 1].listed = true;
                visitObject(property.initializer, path);
            }
        }
    };

    const visitMember = (member: TS.ClassElement, scope: string): void => {
        if (ts.isConstructorDeclaration(member)) {
            push(member, { name: "constructor", scope, kind: "constructor", fn: member });
            return;
        }

        const name = nameOf(member.name);
        if (name === null) {
            return;
        }

        if (ts.isMethodDeclaration(member) || ts.isGetAccessor(member) || ts.isSetAccessor(member)) {
            const kind = ts.isMethodDeclaration(member) ? "method" : ts.isGetAccessor(member) ? "getter" : "setter";
            visitBody(member.body, push(member, { name, scope, kind, fn: member }));
        } else if (ts.isPropertyDeclaration(member)) {
            const fn = functionOf(member.initializer);
            push(member, { name, scope, kind: "property", fn }, member.type?.end ?? member.name.end);
        }
    };

    const visit = (node: TS.Node, scope: string, nested = false): void => {
        if (ts.isFunctionDeclaration(node)) {
            visitBody(node.body, push(node, { name: node.name?.text ?? "default", scope, kind: "function", fn: node }));
        } else if (ts.isClassDeclaration(node)) {
            const path = push(node, {
                name: node.name?.text ?? "default",
                scope,
                kind: "class",
                block: braces(node.members, node),
            });
            for (const member of node.members) {
                visitMember(member, path);
            }
        } else if (ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node)) {
            const kind = ts.isEnumDeclaration(node) ? "enum" : "interface";
            push(node, { name: node.name.text, scope, kind, block: braces(node.members, node) });
        } else if (ts.isTypeAliasDeclaration(node)) {
            const block = ts.isTypeLiteralNode(node.type) ? braces(node.type.members, node.type) : undefined;
            push(
                node,
                { name: node.name.text, scope, kind: "type", block },
                (node.typeParameters?.end ?? node.name.end) + (node.typeParameters === undefined ? 0 : 1)
            );
        } else if (ts.isModuleDeclaration(node)) {
            const inner = node.body !== undefined && ts.isModuleBlock(node.body) ? node.body : undefined;
            const block = inner === undefined ? undefined : { from: inner.getStart(source) + 1, to: inner.end - 1 };
            const path = push(node, { name: node.name.text, scope, kind: "namespace", block });
            for (const statement of inner?.statements ?? []) {
                visit(statement, path);
            }
        } else if (ts.isVariableStatement(node)) {
            for (const declaration of node.declarationList.declarations) {
                const name = nameOf(declaration.name);
                if (name === null) {
                    continue;
                }

                // `const a = 1, b = 2`: the statement is not the declaration of one of them.
                const single = node.declarationList.declarations.length === 1;
                const fn = functionOf(declaration.initializer);
                if (scope !== "" && nested && fn === undefined) {
                    // A local value of a function is no place that somebody names.
                    continue;
                }

                const path = push(
                    single ? node : declaration,
                    { name, scope, kind: "variable", fn },
                    declaration.type?.end ?? declaration.name.end
                );
                visitObject(declaration.initializer, path);
                visitBody(fn?.body, path);
            }
        }
    };

    /** The named functions inside of a function: `outer.inner`. */
    const visitBody = (body: TS.Node | undefined, scope: string): void => {
        if (body === undefined || !ts.isBlock(body)) {
            return;
        }

        for (const statement of body.statements) {
            if (ts.isFunctionDeclaration(statement) || ts.isVariableStatement(statement)) {
                visit(statement, scope, true);
            }
        }
    };

    for (const statement of source.statements) {
        visit(statement, "");
    }

    return found;
};
