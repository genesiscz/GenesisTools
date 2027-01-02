import { Database } from "bun:sqlite";
import { existsSync, lstatSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
// lint-rules-ignore: compress intentionally reuses du's native read-only metadata walker instead of implementing a second filesystem scan.
import { listCompressionFiles, listCompressionListing } from "@app/du/lib/engine";
import {
    compressionEntryOf,
    hasTextHeader,
    type Mirror,
    type NativeCompressionEntry,
    openPaths,
    plan,
    remnantsOf,
    TMP_PREFIX,
    type TransparentWriter,
} from "@genesiscz/utils/compress/transparent";
import { loadTransparentConfig } from "@genesiscz/utils/compress/transparent-config";
import { applyTransparent } from "@genesiscz/utils/compress/transparent-run";
import { requireDuration } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { getCloneId, getPrivateSize } from "@genesiscz/utils/macos/apfs";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { readLoad as machineLoad } from "@genesiscz/utils/system/load";

export interface TransparentOptions {
    root: string[];
    mirror: string[];
    preset?: string;
    older?: string;
    minKb?: string;
    ext?: string;
    algorithm?: string | boolean;
    onBattery?: boolean;
    /** Apply only: do nothing while the 1-minute load average is above this. */
    maxLoad?: string;
    /** Apply only: stop starting files after this many GiB of allocated input; the rest waits for the next run. */
    maxGb?: string;
    json?: boolean;
}

function mirrorsOf(values: string[]): Mirror[] {
    return values.map((value) => {
        const separator = value.indexOf("=");
        if (separator < 1 || separator === value.length - 1) {
            throw new Error("--mirror requires <from>=<to>");
        }

        return { from: resolve(value.slice(0, separator)), to: resolve(value.slice(separator + 1)) };
    });
}

function positiveNumber(flag: string, value: string | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
        throw new Error(`${flag} must be a positive number`);
    }

    return number;
}

/**
 * A root is a folder to walk or one regular file to plan, read without following a link: a symbolic link is refused,
 * one to a folder too, since the walker would otherwise rewrite the files of its target. Anything else is refused.
 */
function splitRoots(roots: string[]): { folders: string[]; files: string[] } {
    const folders: string[] = [];
    const files: string[] = [];
    for (const root of roots) {
        const stat = lstatSync(root, { throwIfNoEntry: false });
        if (stat === undefined) {
            throw new Error(`Path not found: ${root}`);
        }

        if (stat.isDirectory()) {
            folders.push(root);
        } else if (stat.isFile()) {
            files.push(root);
        } else {
            throw new Error(`Not a folder or a regular file: ${root}`);
        }
    }

    return { folders, files };
}

/** Query the existing clone metadata index read-only, and recheck clone IDs before trusting rows. */
function indexedPartners(ids: string[]): Map<string, string[]> {
    const result = new Map<string, string[]>();
    const dbPath = genesisToolsDir("macos-clones", "cache", "file-meta.db");
    if (ids.length === 0 || !existsSync(dbPath)) {
        return result;
    }

    const db = new Database(dbPath, { readonly: true, create: false });
    try {
        if (!db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='file_meta'").get()) {
            return result;
        }

        for (let at = 0; at < ids.length; at += 1000) {
            const chunk = ids.slice(at, at + 1000);
            const rows = db
                .query<{ path: string; clone_id: string }, string[]>(
                    `SELECT path,clone_id FROM file_meta WHERE clone_id IN (${chunk.map(() => "?").join(",")})`
                )
                .all(...chunk);
            for (const row of rows) {
                if (getCloneId(row.path)?.toString(16) !== row.clone_id) {
                    continue;
                }

                const members = result.get(row.clone_id) ?? [];
                members.push(row.path);
                result.set(row.clone_id, members);
            }
        }
    } finally {
        db.close();
    }

    return result;
}

export async function runTransparentPaths({
    paths,
    options,
    apply,
    writer,
    readLoad = () => machineLoad().one,
}: {
    paths: string[];
    options: TransparentOptions;
    apply: boolean;
    writer: TransparentWriter;
    /** The 1-minute load average; a test passes its own. */
    readLoad?: () => number;
}) {
    if (process.platform !== "darwin") {
        throw new Error("Transparent compression requires macOS/APFS");
    }

    const config = await loadTransparentConfig();
    if (options.preset !== undefined && options.preset !== "agents") {
        throw new Error("The transparent preset is agents");
    }

    const explicit = [...paths, ...options.root];
    const roots = [
        ...new Set(
            (explicit.length > 0 ? explicit : Object.values(config.harnesses).flatMap((harness) => harness.roots)).map(
                (root) => resolve(root)
            )
        ),
    ];
    const mirrors =
        options.mirror.length > 0
            ? mirrorsOf(options.mirror)
            : Object.values(config.harnesses).flatMap((harness) => harness.mirrors ?? []);
    const older = options.older ?? config.defaults.olderThan;
    const minKb = Number(options.minKb ?? config.defaults.minKb);
    if (!Number.isFinite(minKb) || minKb < 0) {
        throw new Error("--min-kb must be nonnegative");
    }

    const olderThanMs = requireDuration(older);
    const maxLoad = positiveNumber("--max-load", options.maxLoad);
    const maxGb = positiveNumber("--max-gb", options.maxGb);
    const maxInputBytes = maxGb === undefined ? undefined : Math.floor(maxGb * 1024 ** 3);
    const { folders: folderRoots, files: fileRoots } = splitRoots(roots);
    // The load is read once, before any walk: a busy machine does nothing, so the walk does not add to the load.
    const load = apply && maxLoad !== undefined ? readLoad() : null;
    const busy = load !== null && maxLoad !== undefined && load > maxLoad;

    const exts = new Set((options.ext?.split(",") ?? config.defaults.exts).map((ext) => ext.trim().toLowerCase()));
    // The walker returns only files of a listed type at or above the floor, plus every transaction remnant
    // (`.cold-*`, any size) so its recovery still runs. Memory follows the candidates, not the whole tree.
    // A clone partner below the floor or of another type is not seen here; the clone index still names it.
    const listings = busy
        ? []
        : await Promise.all(
              folderRoots.map((root) =>
                  listCompressionListing(root, { minBytes: minKb * 1024, exts: [...exts], keepPrefixes: [TMP_PREFIX] })
              )
          );
    // A single file is listed by what it is, not by a walk; `plan` then filters it like every other entry.
    const fileEntries = busy ? [] : fileRoots.map(compressionEntryOf);
    const entries = [
        ...new Map<string, NativeCompressionEntry>(
            [...listings.flatMap((listing) => listing.entries), ...fileEntries].map((entry) => [entry.path, entry])
        ).values(),
    ];
    const discoveryFiltered = listings.reduce((sum, listing) => sum + listing.walked - listing.entries.length, 0);
    const first = plan(entries, {
        olderThanMs,
        minBytes: minKb * 1024,
        exts,
        open: new Set(),
        now: Date.now(),
        maxBytes: writer.maxBytes,
    });
    const held = first.candidates.length > 0 ? await openPaths() : new Set<string>();
    const closed = first.candidates.filter((candidate) => !held.has(candidate.path));
    first.skips.open += first.candidates.length - closed.length;
    const candidates = closed.filter(hasTextHeader);
    first.skips["other-type"] += closed.length - candidates.length;
    const partners = indexedPartners([
        ...new Set(candidates.map((candidate) => candidate.cloneId ?? "").filter(Boolean)),
    ]);
    const live = new Map<string, string[]>();
    for (const entry of entries) {
        if (entry.cloneId) {
            const members = live.get(entry.cloneId) ?? [];
            members.push(entry.path);
            live.set(entry.cloneId, members);
        }
    }

    for (const candidate of candidates) {
        const hints = mirrors.flatMap((mirror) => {
            const suffix = relative(mirror.from, candidate.path);
            return suffix === "" || suffix.startsWith("..") || isAbsolute(suffix) ? [] : [join(mirror.to, suffix)];
        });
        candidate.partners = [
            ...new Set([
                ...(partners.get(candidate.cloneId ?? "") ?? []),
                ...(live.get(candidate.cloneId ?? "") ?? []),
                ...hints.filter(existsSync),
            ]),
        ].filter((partner) => partner !== candidate.path);
        candidate.privateBytes = getPrivateSize(candidate.path) ?? 0;
    }

    const view = {
        apply,
        roots,
        writer: writer.name,
        algorithm: writer.algorithm,
        writerMaxBytes: writer.maxBytes,
        olderThan: older,
        files: candidates.length,
        inputBytes: candidates.reduce((sum, candidate) => sum + candidate.alloc, 0),
        skips: first.skips,
        /** Regular files the walker left out at discovery: below the size floor or not a listed type. */
        discoveryFiltered,
        tooBigBytes: first.tooBigBytes,
        tooBigReason: `writer ${writer.name} limit ${writer.maxBytes} bytes; transcripts are never split`,
        candidates,
        stale: [...new Set([...first.stale, ...(busy ? [] : fileRoots.flatMap(remnantsOf))])],
        /** What the apply budget was and what it saw. `skippedLoad` means nothing was walked or changed. */
        budget: { maxLoad: maxLoad ?? null, load, skippedLoad: busy, maxInputBytes: maxInputBytes ?? null },
    };
    logger.debug(
        { roots, writer: writer.name, algorithm: writer.algorithm, files: candidates.length },
        "transparent compression plan"
    );
    if (!apply) {
        return { ...view, outcomes: [], failed: false };
    }

    if (busy) {
        // The apply shape with nothing done: nothing was walked, so the byte budget deferred nothing.
        return { ...view, outcomes: [], failed: false, deferred: { files: 0, bytes: 0 } };
    }

    // Discover mirror transaction remnants too, including files below the ordinary minimum size.
    const stale = new Set(view.stale);
    for (const mirror of mirrors) {
        for (const root of roots) {
            const suffix = relative(mirror.from, root);
            if (suffix.startsWith("..") || isAbsolute(suffix)) {
                continue;
            }

            const mirrorRoot = join(mirror.to, suffix);
            if (fileRoots.includes(root)) {
                for (const remnant of remnantsOf(mirrorRoot)) {
                    stale.add(remnant);
                }
            } else if (existsSync(mirrorRoot)) {
                // Only the remnants: no regular file reaches this floor, and the prefix is listed whatever its size.
                const remnants = await listCompressionFiles(mirrorRoot, {
                    minBytes: Number.MAX_SAFE_INTEGER,
                    keepPrefixes: [TMP_PREFIX],
                });
                for (const entry of remnants) {
                    if (basename(entry.path).startsWith(".cold-")) {
                        stale.add(entry.path);
                    }
                }
            }
        }
    }

    const result = await applyTransparent({
        candidates,
        stale: [...stale],
        writer,
        onBattery: options.onBattery,
        maxInputBytes,
    });
    return {
        ...view,
        ...result,
        failed: result.outcomes.some((outcome) => outcome.status === "failed" || outcome.status === "conflict"),
    };
}
