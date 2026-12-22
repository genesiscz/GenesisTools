import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { PublishedNote } from "@app/dev-dashboard/config";
import {
    listVaultFiles,
    pickVaultWideMatch,
    type VaultFiles,
    type VaultReadLog,
    type VaultSearch,
} from "@app/dev-dashboard/lib/obsidian/share-assets";
import type { ShareSource } from "@app/dev-dashboard/lib/share/source";
import { vaultShareSource } from "@app/dev-dashboard/lib/share/vault-source";
import { type CodeProof, CodeProofSchema, proveLoadedCode, recheckLoadedCode } from "@genesiscz/utils/bun/code-proof";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";

const { log } = logger.scoped("share-build-receipts");

/** The version of a note a build gave: what decides whether a target needs it. */
export interface NoteVersion {
    fingerprint: string;
    sourceModifiedAt?: string;
}

/**
 * What one build of a note asked the vault, and the version it gave. The build is a function of these answers, the
 * published list (`context`) and the code, so while all three are the same a new build gives the same version.
 */
const ReceiptSchema = z.object({
    fingerprint: z.string(),
    sourceModifiedAt: z.string().optional(),
    context: z.string(),
    /** Vault path to the file's identity before it was read; null when nothing was there. */
    files: z.record(z.string(), z.string().nullable()),
    searches: z.array(z.object({ target: z.string(), fromDir: z.string(), match: z.string().nullable() })),
});
type Receipt = z.infer<typeof ReceiptSchema>;

const ReceiptsSchema = z.object({
    version: z.literal(1),
    code: CodeProofSchema,
    receipts: z.record(z.string(), ReceiptSchema),
});

/** Modules that make a snapshot. A runtime that does not list them cannot prove the code is unchanged. */
const BUILDER_MODULES = [
    "/share/snapshot.ts",
    "/obsidian/share-assets.ts",
    "/obsidian/markdown.ts",
    "/transclude/redact.ts",
    "/marked/lib/marked.esm.js",
];

export function buildReceiptsPath(): string {
    return toolDataDir("share", "cache", "note-builds.json");
}

/**
 * What tells one state of a vault path from the next: the file it really names and that file's inode, size and times
 * (any write moves the change time). Null when the build could not have read a file there.
 */
function vaultFileState(path: string): string | null {
    try {
        const status = statSync(path, { throwIfNoEntry: false });

        return status
            ? `${realpathSync(path)}|${status.dev}:${status.ino}:${status.size}:${status.mtimeMs}:${status.ctimeMs}`
            : null;
    } catch (err) {
        log.debug({ err, path }, "share receipts: a vault path does not stat");
        return null;
    }
}

/**
 * The saved receipts, or null to start empty. `builder` is this process's own copy of this module: every worktree shares
 * the file, and the receipts of another checkout prove only that checkout's code.
 */
function loadReceipts(
    path: string,
    builder: string
): { code: CodeProof; receipts: Map<string, Receipt>; codeMoved: boolean } | null {
    let raw: string;

    try {
        raw = readFileSync(path, "utf8");
    } catch (err) {
        log.debug({ err, path }, "share receipts: none saved yet");
        return null;
    }

    try {
        const saved = ReceiptsSchema.safeParse(SafeJSON.parse(raw, { strict: true }));

        if (!saved.success) {
            log.debug(
                { path, issues: saved.error.issues.slice(0, 3) },
                "share receipts: another shape, starting empty"
            );
            return null;
        }

        if (!Object.hasOwn(saved.data.code.files, builder)) {
            log.debug({ path, builder }, "share receipts: another checkout wrote them, starting empty");
            return null;
        }

        const code = recheckLoadedCode(saved.data.code);

        return code
            ? { code, receipts: new Map(Object.entries(saved.data.receipts)), codeMoved: code !== saved.data.code }
            : null;
    } catch (err) {
        log.debug({ err, path }, "share receipts: unreadable, starting empty");
        return null;
    }
}

export interface BuildReceipts {
    /** The version of the note's last build when everything that build read is the same now; null asks for a build. */
    unchanged(note: PublishedNote): Promise<NoteVersion | null>;
    /**
     * The source to build `note` from; `keep` saves the version the build gave with what it read, unless a read
     * failed in a way that may pass.
     */
    recordBuild(note: PublishedNote): { source: ShareSource; keep(version: NoteVersion): void };
    /** Writes the receipts when one changed. */
    save(): void;
}

/**
 * The receipts of the last builds, for one pass over the published notes. `share sync --changed` runs every few
 * minutes over notes nobody touched, and building each snapshot only to compare its fingerprint cost 36 s of CPU for 69
 * notes. A receipt skips that build only when each file the build read, each place it found empty, each name search,
 * the published list and the code itself read the same as then.
 */
export function openBuildReceipts(options: {
    vaultRoot: string;
    published: readonly PublishedNote[];
    path?: string;
    /** Tests: when this process started, and the proof of its code. */
    prove?: () => CodeProof | null;
    /** Tests: the module that stands for this checkout's builder. */
    builder?: string;
}): BuildReceipts {
    const { vaultRoot, published } = options;
    const path = options.path ?? buildReceiptsPath();
    const saved = loadReceipts(path, options.builder ?? import.meta.path);
    const receipts = saved?.receipts ?? new Map<string, Receipt>();
    const prove = options.prove ?? (() => proveLoadedCode({ mustHold: BUILDER_MODULES }));
    let changed = saved?.codeMoved ?? false;
    let walk: Promise<VaultFiles> | undefined;
    const vaultFiles = (): Promise<VaultFiles> => {
        walk ??= listVaultFiles(vaultRoot);
        return walk;
    };
    const publishedList = published.map(({ slug, vaultPath }) => [slug, vaultPath]);
    const publishedDigest = createHash("sha256")
        .update(SafeJSON.stringify([vaultRoot, vaultFileState(vaultRoot)?.split("|")[0] ?? null, publishedList]))
        .digest("hex");
    const contextOf = (note: PublishedNote): string =>
        `${publishedDigest}|${note.slug}|${note.publishedAt}|${note.vaultPath}`;

    return {
        unchanged: async (note) => {
            const receipt = receipts.get(note.slug);

            if (!receipt || receipt.context !== contextOf(note)) {
                return null;
            }

            for (const [vaultPath, state] of Object.entries(receipt.files)) {
                if (vaultFileState(resolve(vaultRoot, vaultPath)) !== state) {
                    return null;
                }
            }

            if (receipt.searches.length > 0) {
                const files = await vaultFiles();

                if (receipt.searches.some((s) => pickVaultWideMatch(files, s.target, s.fromDir) !== s.match)) {
                    return null;
                }
            }

            return { fingerprint: receipt.fingerprint, sourceModifiedAt: receipt.sourceModifiedAt };
        },
        recordBuild: (note) => {
            const files = new Map<string, string | null>();
            const searches: VaultSearch[] = [];
            let incomplete = false;
            const reads: VaultReadLog = {
                file: (vaultPath) => {
                    // The first state counts: the build read the file after it, never before.
                    if (!files.has(vaultPath)) {
                        files.set(vaultPath, vaultFileState(resolve(vaultRoot, vaultPath)));
                    }
                },
                search: (search) => {
                    searches.push(search);
                },
                failed: (vaultPath) => {
                    log.debug(
                        { slug: note.slug, vaultPath },
                        "share receipts: a read failed, so this build is not kept"
                    );
                    incomplete = true;
                },
            };

            return {
                source: vaultShareSource({ vaultFiles, reads }),
                keep: (version) => {
                    // The snapshot lacks what the failed read would have given, while no file state changed.
                    if (incomplete) {
                        changed = receipts.delete(note.slug) || changed;
                        return;
                    }

                    receipts.set(note.slug, {
                        ...version,
                        context: contextOf(note),
                        files: Object.fromEntries(files),
                        searches,
                    });
                    changed = true;
                },
            };
        },
        save: () => {
            if (!changed) {
                return;
            }

            const code = prove();

            if (!code) {
                log.debug({ path }, "share receipts: not saved, the code of this process is not proven");
                return;
            }

            const slugs = new Set(published.map(({ slug }) => slug));
            const kept = Object.fromEntries([...receipts].filter(([slug]) => slugs.has(slug)));

            try {
                atomicWriteFileSync(
                    path,
                    SafeJSON.stringify(
                        {
                            version: 1,
                            // A receipt from an earlier pass stands on the modules that pass had loaded as well.
                            code: { bun: code.bun, files: { ...saved?.code.files, ...code.files } },
                            receipts: kept,
                        },
                        { strict: true }
                    ),
                    { mode: 0o600 }
                );
                log.debug({ path, receipts: Object.keys(kept).length }, "share receipts saved");
            } catch (err) {
                log.warn({ err, path }, "share receipts not saved; the next pass builds every note again");
            }
        },
    };
}
