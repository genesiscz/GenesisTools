/**
 * The text that a question about an AI account offers to show. It holds mails and notes, so it never goes into the
 * request journal, which stays on disk: it lies in one folder, readable by the person only, while the question is open.
 * The app reads a file of that folder and no other (`SendsFile` in `RequestPresent.swift`).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/storage";
import type { ConsentAsk } from "./types";

const { log } = logger.scoped("ai-use");

/** A file this young can belong to a question that is not posted yet. */
const UNPOSTED_MS = 10 * 60_000;

/**
 * Names what a question showed, without its words, so that a "just this once" goes only to a run that sends the same.
 * While the text does not exist yet, the question showed the case at hand and why there is no text.
 */
export function sendsKeyOf({ purpose, sends }: Pick<ConsentAsk, "purpose" | "sends">): string {
    const shown = typeof sends.text === "string" ? ["text", sends.text] : ["later", purpose, sends.text.later];
    return createHash("sha256").update(shown.join("\0")).digest("hex");
}

export const sendsFolder = (): string => genesisToolsDir("ai", "sends");

export function sendsPathOf(requestId: string): string {
    return join(sendsFolder(), `${createHash("sha256").update(requestId).digest("hex")}.txt`);
}

export function writeSendsFile(requestId: string, text: string): { file: string; bytes: number; words: number } {
    const file = sendsPathOf(requestId);
    mkdirSync(sendsFolder(), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(file, text, { mode: 0o600 });
    return { file, bytes: Buffer.byteLength(text, "utf8"), words: text.split(/\s+/).filter(Boolean).length };
}

/** Removes one file of the folder. A path that leads anywhere else is left alone. */
export function removeSendsFile(file: string): void {
    if (dirname(resolve(file)) !== resolve(sendsFolder())) {
        log.warn({ file }, "not a file of the sends folder, left as it is");
        return;
    }

    try {
        unlinkSync(file);
    } catch (error) {
        log.debug({ error, file }, "the text of the question was already gone");
    }
}

/** Removes what no open question names: what a crash or a question that ended elsewhere left. */
export function sweepSendsFiles({ open, now = Date.now() }: { open: ReadonlySet<string>; now?: number }): void {
    let names: string[];
    try {
        names = readdirSync(sendsFolder());
    } catch (error) {
        log.debug({ error }, "no folder of question texts yet");
        return;
    }

    for (const name of names) {
        const file = join(sendsFolder(), name);

        try {
            if (!open.has(file) && now - statSync(file).mtimeMs >= UNPOSTED_MS) {
                removeSendsFile(file);
            }
        } catch (error) {
            log.debug({ error, file }, "a question text went away while it was looked at");
        }
    }
}
