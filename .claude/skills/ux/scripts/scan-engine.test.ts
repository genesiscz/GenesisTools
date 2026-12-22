import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { swiftFiles } from "./scan-engine";

describe("Swift scanner file discovery", () => {
    it("finds nested Swift files and excludes hidden, build and test directories", () => {
        const root = mkdtempSync(join(tmpdir(), "swift-scan-"));
        const source = join(root, "Sources");
        mkdirSync(source);
        const file = join(source, "View.swift");
        writeFileSync(file, "struct ExampleView {}\n");
        writeFileSync(join(source, "README.md"), "ignored");

        for (const name of [".hidden", ".build", "Tests"]) {
            mkdirSync(join(root, name));
            writeFileSync(join(root, name, "Ignored.swift"), "ignored");
        }

        const files: string[] = [];
        swiftFiles(root, files);
        expect(files).toEqual([file]);

        const direct: string[] = [];
        swiftFiles(file, direct);
        expect(direct).toEqual([file]);
    });

    it("skips dangling links, ancestor cycles and linked Swift files", () => {
        const root = mkdtempSync(join(tmpdir(), "swift-scan-links-"));
        const file = join(root, "View.swift");
        writeFileSync(file, "struct ExampleView {}\n");
        const links = [join(root, "a-dangling.swift"), join(root, "b-cycle"), join(root, "c-linked.swift")];
        symlinkSync(join(root, "missing"), links[0]);
        symlinkSync(root, links[1]);
        symlinkSync(file, links[2]);

        const files: string[] = [];
        swiftFiles(root, files);
        expect(files).toEqual([file]);

        for (const link of links) {
            const direct: string[] = [];
            swiftFiles(link, direct);
            expect(direct).toEqual([]);
        }
    });
});

describe("Web scanner", () => {
    it("reads TSX, leaves out tests and generated files, and lists an id drawn as text", () => {
        const root = mkdtempSync(join(tmpdir(), "web-scan-"));
        writeFileSync(join(root, "Row.tsx"), "export const Row = () => <span>{row.sessionId}</span>;\n");
        writeFileSync(join(root, "Row.test.tsx"), "const again = <span>{row.sessionId}</span>;\n");
        writeFileSync(join(root, "routeTree.gen.ts"), "const generated = `${row.sessionId}`;\n");
        const result = Bun.spawnSync([process.execPath, new URL("./web-scan.ts", import.meta.url).pathname, root], {
            env: process.env,
        });
        expect(result.exitCode).toBe(0);
        const output = result.stdout.toString();
        expect(output).toContain("1 TypeScript files");
        expect(output).toContain("raw-id [1]");
        expect(output).toContain("Row.tsx:1");
    });
});

describe("Swift audit scanner candidates", () => {
    it("includes AppKit actions without including background-only process calls", () => {
        const root = mkdtempSync(join(tmpdir(), "swift-action-scan-"));
        writeFileSync(
            join(root, "Action.swift"),
            "final class Action: NSObject {\n@IBAction func run() {\nprocess.waitUntilExit()\n}\n}\n"
        );
        writeFileSync(join(root, "Worker.swift"), "final class Worker {\nprocess.waitUntilExit()\n}\n");
        const result = Bun.spawnSync(
            [process.execPath, new URL("../../swift/scripts/swift-scan.ts", import.meta.url).pathname, root],
            { env: process.env }
        );
        expect(result.exitCode).toBe(0);
        const output = result.stdout.toString();
        expect(output).toContain("process-or-encode [1]");
        expect(output).toContain("Action.swift:3");
        expect(output).not.toContain("Worker.swift:");
    });

    it("flags either frame dimension below 22 without matching larger numbers", () => {
        const root = mkdtempSync(join(tmpdir(), "swift-target-scan-"));
        writeFileSync(
            join(root, "Targets.swift"),
            [
                ".frame(width: 21, height: 21)",
                ".frame(width: 40, height: 10)",
                ".frame(width: 22, height: 22)",
                ".frame(width: 121, height: 100)",
                ".frame(height: 21.5)",
            ].join("\n")
        );
        const result = Bun.spawnSync([process.execPath, new URL("./ux-scan.ts", import.meta.url).pathname, root], {
            env: process.env,
        });
        expect(result.exitCode).toBe(0);
        const candidates = result.stdout.toString().split("- small-frame")[1]?.split("- small-glyph-button")[0];
        expect(candidates).toContain("[3]");
        expect(candidates).toContain("Targets.swift:1");
        expect(candidates).toContain("Targets.swift:2");
        expect(candidates).toContain("Targets.swift:5");
        expect(candidates).not.toContain("Targets.swift:3");
        expect(candidates).not.toContain("Targets.swift:4");
    });

    it("keeps a selectable text only when a line limit sits in the same chain", () => {
        const root = mkdtempSync(join(tmpdir(), "swift-selectable-scan-"));
        writeFileSync(
            join(root, "Texts.swift"),
            [
                "Text(summary)",
                "    .lineLimit(6)",
                "    .textSelection(.enabled)",
                "Spacer()",
                "Spacer()",
                "Spacer()",
                "Spacer()",
                "Spacer()",
                "Spacer()",
                "Text(title)",
                "    .textSelection(.enabled)",
            ].join("\n")
        );
        const result = Bun.spawnSync([process.execPath, new URL("./ux-scan.ts", import.meta.url).pathname, root], {
            env: process.env,
        });
        expect(result.exitCode).toBe(0);
        const candidates = result.stdout.toString().split("- selectable-line-limit")[1]?.split("\n- ")[0];
        expect(candidates).toContain("[1]");
        expect(candidates).toContain("Texts.swift:3");
        expect(candidates).not.toContain("Texts.swift:11");
    });
});

/** The report's block of one check: from its name to the next check, pass or fact. */
function blockOf(output: string, check: string): string {
    return output.split(`- ${check} [`)[1]?.split(/\n(?:- |## )/)[0] ?? "";
}

function scanFolder(script: string, files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "ux-scan-"));
    for (const [name, text] of Object.entries(files)) {
        writeFileSync(join(root, name), text);
    }

    const result = Bun.spawnSync([process.execPath, new URL(script, import.meta.url).pathname, root], {
        env: process.env,
    });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
}

describe("Report of a scan", () => {
    it("names the checks without a candidate on one line, so the candidates stay in view", () => {
        const output = scanFolder("./ux-scan.ts", { "View.swift": "Text(name).onTapGesture { open() }\n" });
        expect(output).toContain("- tap-gesture [1]:");
        expect(output).toMatch(/^- no candidates: .*\bbare-button\b.*\bdrop-target\b/m);
        expect(output).not.toContain("[0]");
    });
});

describe("Swift candidates for answers and cut words", () => {
    it("lists state set from an awaited answer, unless it stays local until something is compared", () => {
        const output = scanFolder("./ux-scan.ts", {
            "Loose.swift": "func load() async {\n    rows = try? await client.fetch(query)\n}\n",
            "Later.swift":
                "func load() async {\n    let answer = await client.fetch(query)\n    rows = answer.rows\n}\n",
            "Local.swift": "func load() async {\n    let answer = await client.fetch(query)\n    show(answer)\n}\n",
            "Guarded.swift": [
                "func load() async {",
                "    let mine = nextGeneration()",
                "    fetched = try? await client.fetch(query)",
                "    guard mine == generation else { return }",
                "}",
            ].join("\n"),
            "Held.swift": [
                "func load() async {",
                "    let answer = await client.fetch(query)",
                "    guard mine == generation else { return }",
                "    rows = answer.rows",
                "}",
            ].join("\n"),
            "Early.swift": [
                "func load() async {",
                "    let answer = await client.fetch(query)",
                "    rows = answer.rows",
                "    guard mine == generation else { return }",
                "}",
            ].join("\n"),
            "Named.swift":
                "func load() async {\n    let answer = await client.fetch(query)\n    tokenCount = answer.tokenCount\n}\n",
            "Ignored.swift": "func send() async {\n    _ = try? await client.post(text)\n}\n",
        });
        const found = blockOf(output, "late-answer");
        expect(found).toContain("Loose.swift:2");
        expect(found).toContain("Later.swift:2");
        expect(found).not.toContain("Local.swift");
        expect(found).toContain("Guarded.swift:3");
        expect(found).toContain("Early.swift:2");
        expect(found).toContain("Named.swift:2");
        expect(found).not.toContain("Held.swift");
        expect(found).not.toContain("Ignored.swift");
    });

    it("lists one-line text with no way to its full words", () => {
        const output = scanFolder("./ux-scan.ts", {
            "Cut.swift": "Text(status)\n    .lineLimit(1)\n",
            "Whole.swift": "Text(status)\n    .lineLimit(1)\n    .instantTooltip(status)\n",
        });
        const found = blockOf(output, "cut-text");
        expect(found).toContain("Cut.swift (1): lines 2");
        expect(found).not.toContain("Whole.swift");
    });

    it("lists an error described in the machine's words", () => {
        const output = scanFolder("./ux-scan.ts", {
            "Model.swift": "lastError = String(describing: error)\nnote = failure.errorDescription\n",
        });
        const found = blockOf(output, "raw-error-text");
        expect(found).toContain("Model.swift:1");
        expect(found).toContain("Model.swift:2");
    });
});

describe("Web candidates for raw ids", () => {
    it("leaves out an id handed to the name component, a copy control, a key or a data attribute", () => {
        const output = scanFolder("./web-scan.ts", {
            "Row.tsx": [
                "<WorkerName who={item.worker} link />",
                '<CopyButton text={row.sessionId} label="Copy the session id" />',
                "<div data-session={row.sessionId} />",
                "<span>{row.sessionId}</span>",
                "<li key={row.sessionId}>{row.sessionId}</li>",
                "<div><CopyButton text={row.sessionId} />{row.sessionId}</div>",
                "<CopyButton onCopy={() => done()} text={row.sessionId} />",
            ].join("\n"),
        });
        const found = blockOf(output, "raw-id");
        expect(found).toStartWith("3]");
        expect(found).toContain("Row.tsx:6");
        expect(found).toContain("Row.tsx:4");
        expect(found).toContain("Row.tsx:5");
    });
});
