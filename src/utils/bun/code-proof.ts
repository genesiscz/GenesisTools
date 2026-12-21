import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";

const { log } = logger.scoped("code-proof");

/**
 * The code that computed a saved result: the bytes of every module its process had loaded, and the runtime. A result
 * kept with it may be reused only while `recheckLoadedCode` says every one of them is still the same.
 */
export const CodeProofSchema = z.object({
    bun: z.string(),
    files: z.record(z.string(), z.object({ identity: z.string(), sha256: z.string() })),
});
export type CodeProof = z.infer<typeof CodeProofSchema>;

function identity(path: string): { text: string; changedAtMs: number } | null {
    const status = statSync(path, { throwIfNoEntry: false });

    return status
        ? {
              text: `${status.ino}:${status.size}:${status.mtimeMs}:${status.ctimeMs}`,
              changedAtMs: Math.max(status.mtimeMs, status.ctimeMs),
          }
        : null;
}

function digest(path: string): string {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * The proof of the code this process runs, taken after the work it stands for (a module loaded on demand counts).
 * Null, so nothing may be kept, when a loaded file changed after the process started (the file on disk is then not the
 * code that ran), or when the runtime does not list a module of `mustHold` (path endings): a list that misses the code
 * in question proves nothing about it.
 */
export function proveLoadedCode({
    mustHold,
    startedAt = performance.timeOrigin,
    paths = Object.keys(require.cache),
}: {
    mustHold: readonly string[];
    startedAt?: number;
    /** Tests: the loaded modules. */
    paths?: readonly string[];
}): CodeProof | null {
    const unlisted = mustHold.filter((ending) => !paths.some((path) => path.endsWith(ending)));

    if (unlisted.length > 0) {
        log.debug({ unlisted, loaded: paths.length }, "code proof: the runtime does not list these modules");
        return null;
    }

    const files: CodeProof["files"] = {};

    for (const path of paths) {
        const now = identity(path);

        if (!now || now.changedAtMs >= startedAt) {
            log.debug({ path }, "code proof: a loaded module changed while this process ran");
            return null;
        }

        files[path] = { identity: now.text, sha256: digest(path) };
    }

    return { bun: Bun.version, files };
}

/**
 * `proof` when every module it names still holds the same bytes, else null. A file written again with the same bytes (a
 * checkout there and back) keeps the proof: the answer then carries its new identity and is another object.
 */
export function recheckLoadedCode(proof: CodeProof): CodeProof | null {
    if (proof.bun !== Bun.version) {
        return null;
    }

    let files = proof.files;

    for (const [path, known] of Object.entries(proof.files)) {
        const now = identity(path);

        if (now?.text === known.identity) {
            continue;
        }

        if (!now || digest(path) !== known.sha256) {
            log.debug({ path }, "code proof: a module changed");
            return null;
        }

        files = { ...files, [path]: { identity: now.text, sha256: known.sha256 } };
    }

    return files === proof.files ? proof : { ...proof, files };
}
