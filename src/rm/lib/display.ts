import { homedir, tmpdir } from "node:os";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatBytes } from "@genesiscz/utils/format";
import type { RmCaller } from "@genesiscz/utils/rm";

/**
 * Who deletes an aside copy outside `tools rm`, as the listing and `approve` say it: the copy waits in /tmp, where
 * macOS tmp_cleaner removes files untouched for 3 days (the keepalive refreshes them, but only from its first run).
 */
export const LOST_COPY_CAUSE = `deleted outside ${toolCommand("rm")}, by macOS tmp_cleaner or a person`;

export interface ShortPathContext {
    home: string;
    /** The real $TMPDIR without its trailing slash, e.g. /var/folders/ab/cd/T. */
    tmpdir: string;
    /** The asking session's full id, so its own scratch reads <scratch>. */
    sessionId: string | null;
}

/** /tmp/<agent dir>/<project>/<full session id>: the scratch folder an agent session owns. */
const SCRATCH = /^\/tmp\/(cc|codex|grok|copilot)\/([^/]+)\/([0-9a-f]{8})[0-9a-f-]{28}(?=\/|$)/;

export function displayContext(caller: RmCaller | null): ShortPathContext {
    return { home: homedir(), tmpdir: tmpdir().replace(/\/+$/, ""), sessionId: caller?.sessionId ?? null };
}

export interface ShortRmPathOptions {
    /** The widest the path may be, in characters (default 48). */
    max?: number;
    /** How a path wider than `max` is cut (default `middleCut`). */
    cut?: (text: string, max: number) => string;
}

/**
 * A path as a list row shows it: ~ for home, /tmp for /private/tmp, $TMPDIR for the per-user temp folder,
 * <scratch> for the asker's own scratch, <project>/<session8> for another session's, cut in the middle.
 */
export function shortRmPath(path: string, ctx: ShortPathContext, options: ShortRmPathOptions = {}): string {
    const { max = 48, cut = middleCut } = options;
    let p = path.startsWith("/private/tmp/") || path === "/private/tmp" ? path.slice("/private".length) : path;
    const tmp = ctx.tmpdir.replace(/^\/private/, "");

    if (tmp && (p === tmp || p.startsWith(`${tmp}/`))) {
        p = `$TMPDIR${p.slice(tmp.length)}`;
    } else if (tmp && p.startsWith(`/private${tmp}`)) {
        p = `$TMPDIR${p.slice(`/private${tmp}`.length)}`;
    }

    const scratch = SCRATCH.exec(p);

    if (scratch) {
        const own = ctx.sessionId !== null && p.slice(0, scratch[0].length).endsWith(ctx.sessionId);
        p = `${own ? "<scratch>" : `${scratch[2]}/${scratch[3]}`}${p.slice(scratch[0].length)}`;
    } else if (p === ctx.home || p.startsWith(`${ctx.home}/`)) {
        p = `~${p.slice(ctx.home.length)}`;
    }

    return cut(p, max);
}

/** Cuts the middle and keeps the last segment whole when it fits: "~/Projects/a-long-client-folder-n…/.smoke.tmp.ts". */
export function middleCut(text: string, max: number): string {
    if (text.length <= max) {
        return text;
    }

    const slash = text.lastIndexOf("/");
    const base = slash >= 0 ? text.slice(slash) : text;

    if (base.length + 2 > max) {
        return `…${text.slice(-(max - 1))}`;
    }

    return `${text.slice(0, max - base.length - 1)}…${base}`;
}

/**
 * Drops whole folders after the first one until the path fits, keeping the tail that tells two paths apart:
 * "~/…/vitrinka/.worktrees/fix-2026-11-09-card-flip/vitrinka". `middleCut` when the tail alone does not fit.
 */
export function tailCut(text: string, max: number): string {
    if (text.length <= max) {
        return text;
    }

    const parts = text.split("/");

    for (let drop = 1; drop < parts.length - 1; drop++) {
        const candidate = [parts[0], "…", ...parts.slice(1 + drop)].join("/");

        if (candidate.length <= max) {
            return candidate;
        }
    }

    return middleCut(text, max);
}

export type AgeLevel = "fresh" | "day" | "old";

/** "11m", "22h", "5d", and how loud to show it: a day old is yellow, three days red. */
export function formatAgeCell(createdAt: string, now: Date): { text: string; level: AgeLevel } {
    const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(createdAt)) / 60_000));
    const text =
        minutes < 60
            ? `${minutes}m`
            : minutes < 48 * 60
              ? `${Math.floor(minutes / 60)}h`
              : `${Math.floor(minutes / 1440)}d`;
    const level: AgeLevel = minutes >= 3 * 1440 ? "old" : minutes >= 1440 ? "day" : "fresh";
    return { text, level };
}

/** A size is worth a second number only when the delete frees clearly less than it. */
const FREEABLE_SHOWN_BELOW = 0.9;

export interface SizedPath {
    bytes?: number;
    freeable?: number;
}

/**
 * "frees 0.7 GB" for the paths of one request (or one row), else null: when a measured path has no `freeable`, and
 * when the difference is small. Several paths are a floor ("at least"): blocks two of them share count for neither.
 */
export function freesNote(paths: readonly SizedPath[]): string | null {
    const sized = paths.filter((path) => path.bytes !== undefined);
    let bytes = 0;
    let freed = 0;

    for (const path of sized) {
        if (path.freeable === undefined) {
            return null;
        }

        bytes += path.bytes ?? 0;
        freed += path.freeable;
    }

    if (freed >= bytes * FREEABLE_SHOWN_BELOW) {
        return null;
    }

    return `${paths.length > 1 ? "frees at least" : "frees"} ${formatBytes(freed)}`;
}
