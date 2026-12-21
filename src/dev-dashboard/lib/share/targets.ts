import { cp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { getConfig, type PublishedNote, saveConfig, withConfigMutation } from "@app/dev-dashboard/config";
import { findPublishedBySlug, publishNote, unpublishNote } from "@app/dev-dashboard/lib/obsidian/publish";
import { type BuildReceipts, type NoteVersion, openBuildReceipts } from "@app/dev-dashboard/lib/share/build-receipts";
import { mdKind } from "@app/dev-dashboard/lib/share/kind";
import { importLegacyShare } from "@app/dev-dashboard/lib/share/legacy-share";
import { shareSnapshotFingerprint, writeShareSnapshot } from "@app/dev-dashboard/lib/share/snapshot";
import { shareTitle } from "@app/dev-dashboard/lib/share/source";
import { vaultShareSource } from "@app/dev-dashboard/lib/share/vault-source";
import { publisher, type TargetOutcome } from "@genesiscz/utils/genesis-tools/publish/publisher";
import { loadShareConfig } from "@genesiscz/utils/genesis-tools/publish/store";
import { logger } from "@genesiscz/utils/logger";
import { makeTempDir } from "@genesiscz/utils/paths";
import { isEditedAfterSync, type SyncRecord } from "@genesiscz/utils/publish/freshness";
import { resolveTargets } from "@genesiscz/utils/publish/targets";

export type { TargetOutcome } from "@genesiscz/utils/genesis-tools/publish/publisher";
export { ALL_TARGETS } from "@genesiscz/utils/publish/targets";

const { log } = logger.scoped("share-targets");
const md = publisher(mdKind);

/** A note's snapshot, built in a folder of its own before any send, with the fingerprint its state is decided by. */
interface BuiltNote extends NoteVersion {
    dir: string;
}

/**
 * Builds the snapshot a send would upload. Its fingerprint, not the note file's time, says whether the note changed:
 * a changed picture or transcluded note changes the snapshot while the note file keeps its time. With `receipts` the
 * build leaves a receipt, so the next pass can tell without a build that nothing it read changed.
 */
async function buildNote(note: PublishedNote, receipts?: BuildReceipts): Promise<BuiltNote> {
    const recording = receipts?.recordBuild(note);
    const source = recording?.source ?? vaultShareSource();
    const sourceModifiedAt = (await source.freshness(note)).editedAt;
    const dir = makeTempDir("share-note-");
    try {
        await writeShareSnapshot({ source, note, dir, sourceModifiedAt });
        const version = { sourceModifiedAt, fingerprint: await shareSnapshotFingerprint(dir) };
        recording?.keep(version);
        return { dir, ...version };
    } catch (error) {
        await rm(dir, { recursive: true, force: true });
        throw error;
    }
}

/**
 * True when a target needs this build: it never got the note, or it holds another version. A sync record with a
 * fingerprint is compared by it; an older record without one is compared by the note file's time.
 */
function needsSend(built: NoteVersion, sync: SyncRecord | undefined): boolean {
    if (!sync) {
        return true;
    }

    if (sync.sourceFingerprint !== undefined) {
        return sync.sourceFingerprint !== built.fingerprint;
    }

    return isEditedAfterSync(built.sourceModifiedAt, sync);
}

async function sendNote(
    note: PublishedNote,
    targetNames: readonly string[],
    prebuilt?: BuiltNote
): Promise<TargetOutcome[]> {
    const built = prebuilt ?? (await buildNote(note));
    let outcomes: TargetOutcome[];
    try {
        ({ outcomes } = await md.publish({
            id: note.slug,
            source: note.vaultPath,
            title: shareTitle(note.vaultPath),
            sourceModifiedAt: built.sourceModifiedAt,
            sourceFingerprint: built.fingerprint,
            targetNames,
            build: async ({ dir }) => {
                if (!(await findPublishedBySlug(note.slug))) {
                    throw new Error(`Note is no longer published: ${note.slug}`);
                }

                await cp(built.dir, dir, { recursive: true });
            },
        }));
    } finally {
        if (!prebuilt) {
            await rm(built.dir, { recursive: true, force: true });
        }
    }

    const config = await loadShareConfig();
    const live = new Set(
        config.targets.filter((target) => target.transport.kind === "mac-live").map((target) => target.name)
    );
    if (outcomes.some((outcome) => live.has(outcome.target) && !outcome.error)) {
        await setLivePublished(note.slug, true);
    }

    return outcomes;
}

async function setLivePublished(slug: string, live: boolean): Promise<void> {
    await withConfigMutation(async () => {
        const config = await getConfig();
        await saveConfig({
            ...config,
            publishedNotes: config.publishedNotes.map((note) => (note.slug === slug ? { ...note, live } : note)),
        });
    });
}

/** Send the UI's newly published note without making the page wait. */
export function shareInBackground(note: PublishedNote): void {
    void (async () => {
        await importLegacyShare();
        await sendNote(note, []);
    })().catch((err: unknown) => {
        log.warn({ err, slug: note.slug }, "background share failed");
    });
}

export async function shareToTargets(options: {
    vaultPath: string;
    targetNames: readonly string[];
}): Promise<{ note: PublishedNote; outcomes: TargetOutcome[] }> {
    await importLegacyShare();
    const config = await loadShareConfig();
    resolveTargets({ targets: config.targets, defaultTarget: config.defaults.target, names: options.targetNames });
    const note = await publishNote(options.vaultPath);

    return { note, outcomes: await sendNote(note, options.targetNames) };
}

/** One note of a sync: its file on this Mac and what each target answered. */
export interface NoteSyncResult {
    note: PublishedNote;
    /** The note's file in the vault on this Mac; absent when no vault is configured. */
    path?: string;
    outcomes: TargetOutcome[];
}

export async function syncShares(options: {
    slugs: readonly string[];
    all: boolean;
    targetNames: readonly string[];
    pickFallback?: (candidates: string[]) => Promise<string | null>;
    /**
     * Only notes whose built snapshot changed since their last sync to each target (or never sent there): its text, a
     * picture or a transcluded note. A note whose vault file is gone is skipped.
     */
    changedOnly?: boolean;
    /** Called after each note, so a caller can report it while the next notes are still sent. */
    onResult?: (result: NoteSyncResult) => void;
}): Promise<NoteSyncResult[]> {
    await importLegacyShare();
    const [{ publishedNotes, obsidianVault }, config, ledger] = await Promise.all([
        getConfig(),
        loadShareConfig(),
        md.list(),
    ]);
    const published = new Set(publishedNotes.map((note) => note.slug));
    const missing = options.slugs.filter((slug) => !published.has(slug));
    if (missing.length > 0) {
        throw new Error(`not published: ${missing.join(", ")}`);
    }

    const byId = new Map(ledger.map((entry) => [entry.id, entry]));
    const selected = options.all ? publishedNotes : publishedNotes.filter((note) => options.slugs.includes(note.slug));
    const notes: PublishedNote[] = [];
    for (const note of selected) {
        if (options.changedOnly && !(await vaultShareSource().freshness(note)).editedAt) {
            log.debug({ slug: note.slug }, "share sync --changed: source missing");
            continue;
        }

        notes.push(note);
    }

    const candidates = config.targets.map(({ name }) => name);
    const previousTargets = (note: PublishedNote) =>
        candidates.filter((name) => Object.hasOwn(byId.get(note.slug)?.syncs ?? {}, name));
    let fallback: string[] = [];
    let fallbackCancelled = false;
    if (!options.targetNames.length && !config.defaults.target && notes.some((note) => !previousTargets(note).length)) {
        if (!options.pickFallback) {
            throw new Error("Choose a share target for notes that have yet to be sent.");
        }

        const picked = await options.pickFallback(candidates);
        fallbackCancelled = picked === null;
        fallback = picked ? [picked] : [];
    }

    const receipts =
        options.changedOnly && obsidianVault
            ? openBuildReceipts({ vaultRoot: obsidianVault, published: publishedNotes })
            : undefined;
    let builds = 0;
    const results: NoteSyncResult[] = [];
    for (const note of notes) {
        const previous = previousTargets(note);
        if (fallbackCancelled && !options.targetNames.length && !previous.length) {
            continue;
        }

        let targetNames = options.targetNames.length ? options.targetNames : previous.length ? previous : fallback;
        // One note that cannot be built (its vault file moved or was deleted) must not stop the notes after it.
        let outcomes: TargetOutcome[];
        let built: BuiltNote | undefined;
        try {
            if (receipts) {
                const syncs = byId.get(note.slug)?.syncs ?? {};
                const wanted = resolveTargets({
                    targets: config.targets,
                    defaultTarget: config.defaults.target,
                    names: targetNames,
                }).map((target) => target.name);
                const behind = (version: NoteVersion) =>
                    wanted.filter((name) => needsSend(version, Object.hasOwn(syncs, name) ? syncs[name] : undefined));
                const known = await receipts.unchanged(note);
                if (known && !behind(known).length) {
                    continue;
                }

                built = await buildNote(note, receipts);
                builds++;
                targetNames = behind(built);
                if (!targetNames.length) {
                    log.debug({ slug: note.slug, fingerprint: built.fingerprint }, "share sync --changed: up to date");
                    continue;
                }
            }

            outcomes = await sendNote(note, targetNames, built);
        } catch (error) {
            // The outcome line below already tells the user; the stack goes to the day log only.
            log.debug({ error, slug: note.slug, vaultPath: note.vaultPath }, "share sync: note not sent");
            const reason = error instanceof Error ? error.message : String(error);
            outcomes = [{ target: targetNames.join(", ") || "default target", error: reason }];
        } finally {
            if (built) {
                await rm(built.dir, { recursive: true, force: true });
            }
        }

        const result: NoteSyncResult = {
            note,
            path: obsidianVault ? resolve(obsidianVault, note.vaultPath) : undefined,
            outcomes,
        };
        results.push(result);
        options.onResult?.(result);
    }

    if (receipts) {
        receipts.save();
        log.debug({ notes: notes.length, builds, sent: results.length }, "share sync --changed: pass done");
    }

    return results;
}

export async function pruneTargets(
    targetNames: readonly string[]
): Promise<Array<{ target: string; removed: string[] }>> {
    await importLegacyShare();
    return md.prune(targetNames);
}

/** Remove the live slug only after the last tracked target is gone. */
export async function unshareFromTargets(options: {
    slug: string;
    targetNames: readonly string[];
}): Promise<TargetOutcome[]> {
    await importLegacyShare();
    const note = await findPublishedBySlug(options.slug);
    if (!note && !(await md.find({ id: options.slug }))) {
        throw new Error(`not published: ${options.slug}`);
    }

    const outcomes = await md.unpublish({ id: options.slug, targetNames: options.targetNames });
    const config = await loadShareConfig();
    const live = new Set(
        config.targets.filter((target) => target.transport.kind === "mac-live").map((target) => target.name)
    );
    if (outcomes.some((outcome) => live.has(outcome.target) && !outcome.error)) {
        await setLivePublished(options.slug, false);
    }

    if (!outcomes.some((outcome) => outcome.error) && !(await md.find({ id: options.slug }))) {
        await unpublishNote(options.slug);
    }

    return outcomes;
}
