import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { formatDate } from "@app/work/ui/lib/dates";
import { workQuery } from "@app/work/ui/lib/hooks";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Input } from "@ui/arc/input/input";
import { Select } from "@ui/arc/select/select";
import { History } from "lucide-react";
import { useMemo, useState } from "react";
import {
    CHANGE_BUCKET_FACE,
    CHANGE_BUCKETS,
    type ChangeBucket,
    type ChangeRow,
    changeActorLabel,
    changeBucket,
    changeText,
} from "./activity-model";

/** The filters of the activity page, as the URL holds them. */
export interface ActivitySearch {
    project?: string;
    /** "owner", a session id, a session title or a harness: the store's `changes` actor filter. */
    actor?: string;
    what?: ChangeBucket;
    item?: string;
    /** After this journal seq (digits), or at or after this time (ISO). */
    since?: string;
}

export interface ActivityPageProps {
    search: ActivitySearch;
    onSearchChange: (patch: Partial<ActivitySearch>) => void;
}

const PAGE = 200;
const ANY = "any";

function sinceParam(since: string | undefined): number | string | undefined {
    if (since === undefined) {
        return undefined;
    }

    return /^\d+$/.test(since) ? Number(since) : since;
}

/** The changes feed of every project, newest first, with filters by project, who, what and item (M3-9). */
export function ActivityPage({ search, onSearchChange }: ActivityPageProps) {
    const projects = useQuery(workQuery("projects", {}));
    // Older pages: the seq each one starts before. Empty is the newest page.
    const [pages, setPages] = useState<number[]>([]);
    const before = pages.at(-1);
    const kinds = search.what !== undefined ? CHANGE_BUCKET_FACE[search.what].kinds : undefined;
    const since = sinceParam(search.since);
    const changes = useQuery({
        ...workQuery("changes", {
            ...(search.project !== undefined ? { project: search.project } : {}),
            ...(search.actor !== undefined ? { actor: search.actor } : {}),
            ...(search.item !== undefined ? { item: search.item } : {}),
            ...(kinds !== undefined && kinds.length > 0 ? { kinds } : {}),
            ...(since !== undefined ? { since } : {}),
            ...(before !== undefined ? { before } : {}),
            limit: PAGE,
        }),
        placeholderData: keepPreviousData,
    });
    const rows = useMemo(
        () =>
            (changes.data?.changes ?? []).filter(
                (change) => search.what === undefined || changeBucket(change) === search.what
            ),
        [changes.data, search.what]
    );
    // Who wrote the lines on screen, so the "Who" menu offers real names; the filter in the URL stays offered too.
    const actors = useMemo(() => {
        const seen = new Map<string, string>();

        for (const change of changes.data?.changes ?? []) {
            seen.set(change.actor, changeActorLabel(change));
        }

        if (search.actor !== undefined && !seen.has(search.actor)) {
            seen.set(search.actor, search.actor);
        }

        return [...seen.entries()].sort(([, a], [, b]) => a.localeCompare(b));
    }, [changes.data, search.actor]);
    const full = (changes.data?.changes.length ?? 0) >= PAGE;
    const last = changes.data?.changes.at(-1)?.seq;
    const filtered =
        search.project !== undefined ||
        search.actor !== undefined ||
        search.what !== undefined ||
        search.item !== undefined ||
        search.since !== undefined;
    const change = (patch: Partial<ActivitySearch>): void => {
        setPages([]);
        onSearchChange(patch);
    };

    return (
        <div className="flex flex-col" data-activity>
            <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
                <h1 className="text-base font-medium">Activity</h1>
                <p className="text-[0.8125rem] text-muted-foreground">
                    Every change in the store, newest first. A line opens its item.
                </p>
            </header>
            <div className="grid grid-cols-2 gap-3 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-3 md:grid-cols-4">
                <Select
                    label="Project"
                    value={search.project ?? ANY}
                    options={[
                        { value: ANY, label: "Every project" },
                        ...(projects.data ?? []).map((project) => ({ value: project, label: project })),
                    ]}
                    onValueChange={(value) => change({ project: value === ANY ? undefined : value })}
                />
                <Select
                    label="Who"
                    value={search.actor ?? ANY}
                    options={[
                        { value: ANY, label: "Anyone" },
                        { value: "owner", label: "Owner" },
                        ...actors
                            .filter(([actor]) => actor !== "owner")
                            .map(([actor, label]) => ({ value: actor, label })),
                    ]}
                    onValueChange={(value) => change({ actor: value === ANY ? undefined : value })}
                />
                <Select
                    label="What"
                    value={search.what ?? ANY}
                    options={[
                        { value: ANY, label: "Any change" },
                        ...CHANGE_BUCKETS.filter((bucket) => bucket !== "other").map((bucket) => ({
                            value: bucket,
                            label: bucketTitle(bucket),
                        })),
                    ]}
                    onValueChange={(value) =>
                        change({ what: CHANGE_BUCKETS.find((bucket) => bucket === value) ?? undefined })
                    }
                />
                <Input
                    label="Item"
                    placeholder="w_…"
                    value={search.item ?? ""}
                    onChange={(event) => {
                        const value = event.target.value.trim();
                        change({ item: value.length > 0 ? value : undefined });
                    }}
                />
            </div>
            {(search.since !== undefined || filtered) && (
                <div className="flex flex-wrap items-center gap-3 px-[var(--work-pad-x)] py-2 text-[0.75rem] text-muted-foreground">
                    {search.since !== undefined && (
                        <span data-activity-since>
                            Since{" "}
                            {/^\d+$/.test(search.since)
                                ? `change ${search.since}`
                                : formatDate(search.since, "dayTime")}
                        </span>
                    )}
                    {filtered && (
                        <button
                            type="button"
                            className="work-link py-0"
                            onClick={() =>
                                change({
                                    project: undefined,
                                    actor: undefined,
                                    what: undefined,
                                    item: undefined,
                                    since: undefined,
                                })
                            }
                        >
                            Clear the filters
                        </button>
                    )}
                </div>
            )}
            {changes.isPending ? (
                <LoadingRows />
            ) : changes.isError ? (
                <ErrorNote error={changes.error} />
            ) : rows.length === 0 ? (
                <EmptyState
                    className="py-12"
                    glyph={<History />}
                    title={filtered ? "No change matches the filters" : "No changes yet"}
                    hint={filtered ? "Clear a filter to see more." : "A change shows here as soon as it lands."}
                />
            ) : (
                <ol className="work-rows" aria-busy={changes.isFetching || undefined}>
                    {rows.map((row) => (
                        <ActivityLine key={row.seq} change={row} onActor={(actor) => change({ actor })} />
                    ))}
                </ol>
            )}
            {(pages.length > 0 || full) && (
                <div className="flex items-center gap-2 px-[var(--work-pad-x)] py-3">
                    {pages.length > 0 && (
                        <Button variant="quiet" size="sm" onClick={() => setPages([])}>
                            Newest
                        </Button>
                    )}
                    {full && last !== undefined && (
                        <Button
                            variant="quiet"
                            size="sm"
                            onClick={() => setPages([...pages, last])}
                            data-activity-older
                        >
                            Older
                        </Button>
                    )}
                </div>
            )}
        </div>
    );
}

function bucketTitle(bucket: ChangeBucket): string {
    const label = CHANGE_BUCKET_FACE[bucket].label;
    return label.charAt(0).toUpperCase() + label.slice(1);
}

function ActivityLine({ change, onActor }: { change: ChangeRow; onActor: (actor: string) => void }) {
    const bucket = changeBucket(change);
    const who = changeActorLabel(change);

    return (
        <li className="work-row" data-change={change.seq} data-bucket={bucket}>
            <span className="work-count w-20 flex-none whitespace-nowrap" title={formatDate(change.ts, "dayTime")}>
                {formatDate(change.ts, "relative")}
            </span>
            <button
                type="button"
                className="work-count w-36 flex-none truncate text-start hover:underline"
                title={`Only the changes of ${who}`}
                onClick={() => onActor(change.actor)}
            >
                {who}
            </button>
            <span
                className={cn(
                    "w-20 flex-none truncate text-[0.75rem]",
                    bucket === "fixed" || bucket === "reopened" ? "work-tone-warn" : "text-muted-foreground"
                )}
            >
                {change.kind}
            </span>
            <Link
                to="/p/$project"
                params={{ project: change.project }}
                search={{ item: change.item }}
                className="flex min-w-0 flex-1 items-baseline gap-2 hover:underline"
            >
                <span className="work-ref">{change.item}</span>
                <span className="min-w-0 truncate" title={change.summary}>
                    {changeText(change)}
                </span>
            </Link>
            <span className="work-count hidden w-24 truncate text-end md:inline">{change.project}</span>
        </li>
    );
}
