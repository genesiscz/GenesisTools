import { resolvePublishedSlug, shareNote } from "@app/dev-dashboard/lib/obsidian/share-note";
import { loadSharePublishConfig } from "@app/dev-dashboard/lib/share/legacy-share";
import {
    type NoteSyncResult,
    pruneTargets,
    syncShares,
    type TargetOutcome,
    unshareFromTargets,
} from "@app/dev-dashboard/lib/share/targets";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { formatMissingEnumHelp, suggestCommand } from "@genesiscz/utils/cli/executor";
import { isInteractive } from "@genesiscz/utils/cli/is-interactive";
import { copyToClipboard } from "@genesiscz/utils/clipboard";
import { out } from "@genesiscz/utils/logger";
import pc from "picocolors";

const SHARE_TOOL = "tools dev-dashboard";

export function pickShareTarget(input: {
    given: string | true;
    candidates: readonly string[];
    subcommand: string[];
    all?: boolean;
}): Promise<string | null> {
    const values = [...input.candidates, ...(input.all === false ? [] : ["all"])];
    const accepts = (value: string): value is string => values.includes(value);
    if (input.given === true ? !isInteractive() : !accepts(input.given)) {
        out.printlnErr(
            formatMissingEnumHelp({
                flag: "--target",
                values,
                given: typeof input.given === "string" ? input.given : undefined,
                suggestion: suggestCommand(SHARE_TOOL, {
                    replaceCommand: [...input.subcommand, "--target", values[0] ?? "<name>"],
                }),
            })
        );
        process.exitCode = 1;
        return Promise.resolve(null);
    }

    return pickEnumFlag({
        tool: SHARE_TOOL,
        subcommand: input.subcommand,
        flag: "--target",
        given: input.given,
        values,
        fallback: values[0] ?? "all",
        accepts,
    });
}

export async function resolveShareTargetFlags(
    values: Array<string | true>,
    subcommand: string[]
): Promise<string[] | null> {
    if (!values.length) {
        return [];
    }

    const candidates = (await loadSharePublishConfig()).targets.map(({ name }) => name);
    const targets = new Set<string>();
    for (const given of values) {
        const target = await pickShareTarget({ given, candidates, subcommand });
        if (!target) {
            return null;
        }

        targets.add(target);
    }

    return [...targets];
}

export interface ShareCommandOptions {
    clipboard: boolean;
    /** `--target` values; empty uses the publish default, "all" every target. */
    targets: string[];
}

function printOutcomes(outcomes: TargetOutcome[]): boolean {
    let failed = false;

    for (const outcome of outcomes) {
        if (outcome.error) {
            failed = true;
            out.printlnErr(`${outcome.target}: failed: ${outcome.error}`);
        } else if (outcome.url) {
            out.println(outcomes.length > 1 ? `${outcome.target}\t${outcome.url}` : outcome.url);
        } else {
            out.printlnErr(`${outcome.target}: done`);
        }
    }

    return !failed;
}

type SyncLabel = "new" | "updated" | "unchanged" | "sent" | "failed" | "mixed" | "not sent";

const SYNC_LABEL_WIDTH = 10;
const SYNC_LABEL_PAINT: Record<SyncLabel, (text: string) => string> = {
    new: pc.green,
    updated: pc.green,
    unchanged: pc.dim,
    sent: pc.green,
    failed: pc.red,
    mixed: pc.yellow,
    "not sent": pc.yellow,
};
/** The order of the counts in the closing line of a sync. */
const SYNC_SUMMARY_LABELS: readonly SyncLabel[] = ["updated", "new", "unchanged", "sent", "failed"];

/** What one send did, in the words a sync prints: `new` is a target's first copy, `sent` a send nothing could compare. */
function syncLabel(outcome: TargetOutcome): SyncLabel {
    if (outcome.error) {
        return "failed";
    }

    if (outcome.change === "first") {
        return "new";
    }

    return outcome.change ?? "sent";
}

/**
 * One synced note: its state and its file on this Mac on stderr, then its link per target on stdout. Targets that
 * disagree make the state `mixed`, with each target's own state after the path.
 */
function printSyncResult(result: NoteSyncResult): boolean {
    const labels = result.outcomes.map(syncLabel);
    const [first, ...others] = [...new Set(labels)];
    const label: SyncLabel = first === undefined ? "not sent" : others.length > 0 ? "mixed" : first;
    const detail =
        label === "mixed"
            ? `  (${result.outcomes.map(({ target }, index) => `${target} ${labels[index]}`).join(", ")})`
            : "";
    out.printlnErr(
        `${SYNC_LABEL_PAINT[label](label.padEnd(SYNC_LABEL_WIDTH))} ${result.path ?? result.note.vaultPath}${detail}`
    );

    return printOutcomes(result.outcomes);
}

function syncSummary(results: NoteSyncResult[]): string {
    const labels = results.flatMap(({ outcomes }) => outcomes.map(syncLabel));
    const counts = SYNC_SUMMARY_LABELS.map((label) => ({
        label,
        count: labels.filter((item) => item === label).length,
    }))
        .filter(({ count }) => count > 0)
        .map(({ label, count }) => `${count} ${label}`);
    const sends = labels.length === results.length ? "" : `, ${labels.length} sends`;

    return `${results.length} notes${sends}: ${counts.join(", ") || "nothing sent"}`;
}

async function guarded(fn: () => Promise<boolean>): Promise<void> {
    try {
        if (!(await fn())) {
            process.exitCode = 1;
        }
    } catch (err) {
        out.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
    }

    await out.flush();
}

/**
 * Same path as the Obsidian reader "publish" button: register a `/share/<slug>` token, send the note to the chosen
 * share targets, print each target's link and copy the first one.
 */
export async function runShare(path: string, opts: ShareCommandOptions): Promise<void> {
    await guarded(async () => {
        const { vaultPath, outcomes, alreadyPublished, slug } = await shareNote(path, opts.targets);
        const ok = printOutcomes(outcomes);
        const delivered = outcomes.filter((outcome) => outcome.url && !outcome.error).length;
        out.printlnErr(
            delivered === 0
                ? `registered ${vaultPath} as ${slug}, but no target received this version`
                : !ok
                  ? `registered ${vaultPath} as ${slug}, sent to ${delivered} of ${outcomes.length} targets`
                  : alreadyPublished
                    ? `already published as ${slug}: ${vaultPath} was sent again, the link stays the same`
                    : `published ${vaultPath}`
        );
        const first = outcomes.find((outcome) => outcome.url)?.url;

        if (opts.clipboard && first) {
            await copyToClipboard(first, { label: "share URL" });
        }

        return ok;
    });
}

/**
 * `share sync [notes...] [--all] [--target <name>] [--prune]`: send published notes again. Each note is reported when
 * it is sent: its state (new, updated, unchanged, failed), its file on this Mac, and its link per target.
 */
export async function runShareSync(
    notes: string[],
    opts: { all: boolean; targets: string[]; prune: boolean; changed?: boolean }
): Promise<void> {
    await guarded(async () => {
        if (!opts.all && notes.length === 0 && !opts.prune) {
            throw new Error("name a note or slug, or pass --all");
        }

        const slugs = await Promise.all(notes.map(resolvePublishedSlug));
        let ok = true;

        if (opts.all || slugs.length > 0) {
            let needsTarget = false;
            const results = await syncShares({
                slugs,
                all: opts.all,
                targetNames: opts.targets,
                changedOnly: opts.changed,
                pickFallback: async (candidates) => {
                    const subcommand = [
                        "share",
                        "sync",
                        ...notes,
                        ...(opts.all ? ["--all"] : []),
                        ...(opts.changed ? ["--changed"] : []),
                        ...(opts.prune ? ["--prune"] : []),
                    ];
                    const picked = await pickShareTarget({ given: true, candidates, subcommand });
                    needsTarget = !picked;
                    return picked;
                },
                onResult: (result) => {
                    ok = printSyncResult(result) && ok;
                },
            });
            if (needsTarget) {
                return false;
            }

            if (opts.changed && results.length === 0) {
                out.printlnErr("nothing changed since the last sync");
            }

            if (results.length > 1) {
                out.printlnErr(syncSummary(results));
            }
        }

        if (opts.prune) {
            for (const { target, removed } of await pruneTargets(opts.targets)) {
                out.printlnErr(
                    `${target}: removed ${removed.length} stale snapshot(s)${removed.length ? `: ${removed.join(", ")}` : ""}`
                );
            }
        }

        return ok;
    });
}

/** `share unshare <note|slug> [--target <name>]`: off those targets, or off every target and unpublished. */
export async function runUnshare(input: string, opts: { targets: string[] }): Promise<void> {
    await guarded(async () => {
        const slug = await resolvePublishedSlug(input);
        const outcomes = await unshareFromTargets({ slug, targetNames: opts.targets });

        return printOutcomes(outcomes);
    });
}
