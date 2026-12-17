/**
 * The overview's "Watching" list (M3-22, M3-23): each watched item with its newest changes, and the changes of the
 * items below a watched epic. It reads the changes feed, so a CLI edit shows here without a reload.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { PairedWords } from "@app/work/ui/components/PairingLink";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { type ChangeRow, changeWho, pointedTitles } from "@app/work/ui/features/activity/activity-model";
import { describeChange, feedRowPerAction } from "@app/work/ui/features/detail/model";
import { formatDate } from "@app/work/ui/lib/dates";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@ui/vitrinka/atoms/button";
import { useMemo } from "react";
import { useWatchScope, watchedRootOf } from "./watched";

const CHANGES_READ = 300;

/** A journal line in the words of the item's activity and the activity page (one table: `describeChange`). */
function changeWords(row: ChangeRow): string {
    const words = describeChange({ kind: row.kind, payload: row.data }, { titles: pointedTitles(row) });
    return words.meta !== undefined && words.meta.length > 0 ? `${words.title}: ${words.meta}` : words.title;
}
const CHANGES_SHOWN = 3;

export function WatchedBlock() {
    const watch = useWatchScope();
    const client = useQueryClient();
    const changes = useQuery({ ...workQuery("changes", { limit: CHANGES_READ }), enabled: watch.refs.length > 0 });
    const unwatch = useWorkWrite("watch");
    const byRoot = useMemo(() => {
        const out = new Map<string, NonNullable<typeof changes.data>["changes"]>();

        // One row for one action: the move a claim or a give-back wrote beside it joins its row.
        for (const row of feedRowPerAction(changes.data?.changes ?? [])) {
            const root = watch.scope.has(row.item) ? watchedRootOf(row.item, watch.refs, watch.above) : undefined;

            if (root !== undefined) {
                const list = out.get(root) ?? [];

                if (list.length < CHANGES_SHOWN) {
                    list.push(row);
                    out.set(root, list);
                }
            }
        }

        return out;
    }, [changes.data, watch]);

    return (
        <section id="watching" className="border-b border-[var(--work-hairline)] py-2" aria-labelledby="watching-title">
            <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 px-[var(--work-pad-x)]">
                <h2 id="watching-title" className="text-[0.8125rem] font-medium">
                    Watching
                </h2>
                <span className="text-[0.75rem] text-muted-foreground" data-watching-count>
                    {watch.refs.length === 0
                        ? "Nothing yet"
                        : `${watch.refs.length} ${watch.refs.length === 1 ? "item" : "items"}${
                              watch.scope.size > watch.refs.length
                                  ? `, ${watch.scope.size - watch.refs.length} below them`
                                  : ""
                          }`}
                </span>
            </div>
            {watch.error !== null && (
                <ReadError
                    what="The watched items"
                    error={watch.error}
                    kept={watch.refs.length > 0}
                    // The watch list is several reads: Retry reads again every one that failed.
                    onRetry={() =>
                        void client.refetchQueries({
                            type: "active",
                            predicate: (query) => query.state.status === "error",
                        })
                    }
                />
            )}
            {watch.partial && (
                <p className="text-xs text-muted-foreground">
                    The store is too large for one read, so some items below a watched one are missing here.
                </p>
            )}
            {changes.isError && <ReadError read={changes} />}
            {watch.refs.length === 0 ? (
                <p className="px-[var(--work-pad-x)] text-[0.8125rem] text-muted-foreground">
                    Watch an item or an epic with the eye in its bar: its changes, and the changes below an epic, show
                    here and in the bell.
                </p>
            ) : (
                <ul className="m-0 flex list-none flex-col p-0" data-watched>
                    {watch.refs.map((ref) => {
                        const face = watch.titles.get(ref);
                        const rows = byRoot.get(ref) ?? [];

                        return (
                            <li key={ref} className="flex flex-col px-[var(--work-pad-x)] py-1" data-watched-item={ref}>
                                <div className="flex min-w-0 items-center gap-2">
                                    {face !== undefined && <StateGlyph state={face.state} />}
                                    <Link
                                        to="/item/$ref"
                                        params={{ ref }}
                                        className="work-link min-w-0 truncate py-0 text-[0.8125rem]"
                                    >
                                        {face?.title ?? ref}
                                    </Link>
                                    <span className="work-ref flex-none">{ref}</span>
                                    {face !== undefined && (
                                        <span className="flex-none text-[0.75rem] text-muted-foreground">
                                            {face.project}
                                        </span>
                                    )}
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        className="ml-auto"
                                        reason={unwatch.isPending ? "Stopping…" : undefined}
                                        aria-label={`Stop watching ${face?.title ?? ref}`}
                                        onClick={() =>
                                            unwatch.mutate({
                                                params: { ref, on: false },
                                                ...(face !== undefined ? { call: { project: face.project } } : {}),
                                                undo: false,
                                            })
                                        }
                                    >
                                        Unwatch
                                    </Button>
                                </div>
                                {rows.length === 0 ? (
                                    <p className="pl-6 text-[0.75rem] text-muted-foreground">
                                        {changes.isPending
                                            ? "Reading its changes…"
                                            : "No change in the last 300 lines of the journal."}
                                    </p>
                                ) : (
                                    <ul className="m-0 flex list-none flex-col p-0 pl-6 text-[0.75rem]">
                                        {rows.map((row) => (
                                            <li
                                                key={row.seq}
                                                className="flex min-w-0 gap-2 text-muted-foreground"
                                                data-watched-change={row.seq}
                                            >
                                                <span className="flex-none" title={formatDate(row.ts, "dayTime")}>
                                                    {formatDate(row.ts, "relative")}
                                                </span>
                                                <span className="min-w-0 truncate">
                                                    <WorkerName who={changeWho(row)} className="text-foreground" />{" "}
                                                    {row.pairing !== undefined ? (
                                                        <PairedWords pairing={row.pairing} />
                                                    ) : (
                                                        changeWords(row)
                                                    )}
                                                    {row.item !== ref &&
                                                        ` · on ${watch.titles.get(row.item)?.title ?? row.item}`}
                                                </span>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
        </section>
    );
}
