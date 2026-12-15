import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import pc from "picocolors";

export async function copyToClipboard(
    content: string,
    options: { silent?: boolean; label?: string } = {}
): Promise<void> {
    // lazy: saves 32.8 ms cold import (tools ts imports lazy, 2026-09-16) — clipboardy ships platform binaries and most runs never touch the clipboard
    const { default: clipboardy } = await import("clipboardy");
    await clipboardy.write(content);

    if (!options.silent) {
        const label = options.label ? ` (${options.label})` : "";
        out.error(pc.green(`✓ Copied to clipboard${label}`));
    }
}

export async function readFromClipboard(): Promise<string> {
    // lazy: saves 32.8 ms cold import (tools ts imports lazy, 2026-09-16) — same reason as copyToClipboard
    const { default: clipboardy } = await import("clipboardy");
    return clipboardy.read();
}

export interface RichClipboardContent {
    html: string;
    /** The plain text copy, for an app that takes no HTML (a terminal, a plain text field). */
    text: string;
}

const JXA_TIMEOUT_MS = 10_000;

// Reads {html, text} as JSON on stdin, so the size of the HTML never meets the argument limit.
const JXA_WRITE_RICH = `
ObjC.import("AppKit");
function run() {
    const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    const input = JSON.parse($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js);
    const board = $.NSPasteboard.generalPasteboard;
    board.clearContents;
    board.setStringForType($(input.html), $.NSPasteboardTypeHTML);
    board.setStringForType($(input.text), $.NSPasteboardTypeString);
    return "ok";
}`;

const JXA_READ_TYPES = `
ObjC.import("AppKit");
function run() {
    return JSON.stringify(ObjC.deepUnwrap($.NSPasteboard.generalPasteboard.types) || []);
}`;

/**
 * Puts HTML and its plain text copy on the clipboard together, so an app that reads HTML (Teams, Mail, Google Docs)
 * pastes formatted text and any other app pastes the plain text. macOS only for now.
 */
export async function copyRichToClipboard(
    content: RichClipboardContent,
    options: { silent?: boolean; label?: string } = {}
): Promise<void> {
    await runJxa(JXA_WRITE_RICH, SafeJSON.stringify(content, { strict: true }));

    if (!options.silent) {
        const label = options.label ? ` (${options.label})` : "";
        out.error(pc.green(`✓ Copied rich text to clipboard${label}`));
    }
}

/** The types on the clipboard now (`public.html`, `public.utf8-plain-text`, …), as proof of what a copy wrote. */
export async function readClipboardTypes(): Promise<string[]> {
    const types: unknown = SafeJSON.parse(await runJxa(JXA_READ_TYPES), { strict: true });

    return Array.isArray(types) ? types.filter((type): type is string => typeof type === "string") : [];
}

async function runJxa(script: string, stdin?: string): Promise<string> {
    if (process.platform !== "darwin") {
        throw new Error("Rich text on the clipboard needs macOS for now; write the HTML to a file instead");
    }

    const proc = Bun.spawn({
        cmd: ["osascript", "-l", "JavaScript", "-e", script],
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: JXA_TIMEOUT_MS,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);

    if (exitCode !== 0) {
        throw new Error(`osascript exited with ${exitCode}: ${stderr.trim() || "no message"}`);
    }

    return stdout.trim();
}
