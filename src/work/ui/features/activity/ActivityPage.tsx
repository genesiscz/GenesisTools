import { EventTime } from "@app/work/ui/components/EventTime";
import { ReadError } from "@app/work/ui/components/Failure";
import { type FilterChip, FilterChips } from "@app/work/ui/components/FilterChips";
import { LabelChip } from "@app/work/ui/components/LabelChip";
import { LoadingRows } from "@app/work/ui/components/notes";
import { PairedWords } from "@app/work/ui/components/PairingLink";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { CreateAction } from "@app/work/ui/features/create";
import { describeChange, feedRowPerAction } from "@app/work/ui/features/detail/model";
import { formatDate } from "@app/work/ui/lib/dates";
import { workQuery } from "@app/work/ui/lib/hooks";
import { toneClass } from "@app/work/ui/lib/vocab";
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
    changeWho,
    pointedTitles,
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
            // One row for one action: the move a claim or a give-back wrote beside it joins its row.
            feedRowPerAction(changes.data?.changes ?? []).filter(
                (change) => search.what === undefined || changeBucket(change) === search.what
            ),
        [changes.data, search.what]
    );
    // Who wrote the lines on screen, so the "Who" menu offers real names; the filter in the URL stays offered too.
    const actors = useMemo(() => {
        const seen = new Map<string, string>();

        for (const change of changes.data?.changes ?? []) {
            seen.set(change.session ?? change.actor, changeActorLabel(change));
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
    const itemTitle = rows.find((row) => row.item === search.item)?.title;
    const chips: FilterChip[] = [
        ...(search.project !== undefined
            ? [
                  {
                      key: "project",
                      label: "Project",
                      value: <LabelChip kind="project" value={search.project} />,
                      words: search.project,
                      onClear: () => change({ project: undefined }),
                  },
              ]
            : []),
        ...(search.actor !== undefined
            ? [
                  {
                      key: "actor",
                      label: "Who",
                      value: <WorkerName who={search.actor} />,
                      words: actors.find(([actor]) => actor === search.actor)?.[1] ?? search.actor,
                      onClear: () => change({ actor: undefined }),
                  },
              ]
            : []),
        ...(search.what !== undefined
            ? [
                  {
                      key: "what",
                      label: "What",
                      value: bucketTitle(search.what),
                      words: bucketTitle(search.what),
                      onClear: () => change({ what: undefined }),
                  },
              ]
            : []),
        ...(search.item !== undefined
            ? [
                  {
                      key: "item",
                      label: "Item",
                      value: (
                          <span className="inline-flex min-w-0 items-baseline gap-1.5" title={itemTitle}>
                              {itemTitle !== undefined && <span className="min-w-0 truncate">{itemTitle}</span>}
                              <span className="work-ref flex-none">{search.item}</span>
                          </span>
                      ),
                      words: itemTitle ?? search.item,
                      onClear: () => change({ item: undefined }),
                  },
              ]
            : []),
        ...(search.since !== undefined
            ? [
                  {
                      key: "since",
                      label: "Since",
                      value: /^\d+$/.test(search.since) ? "your last look" : formatDate(search.since, "dayTime"),
                      words: /^\d+$/.test(search.since)
                          ? `change ${search.since}`
                          : formatDate(search.since, "dayTime"),
                      onClear: () => change({ since: undefined }),
                  },
              ]
            : []),
    ];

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
                    placeholder="Its ref, such as w_1a2b3c4d"
                    value={search.item ?? ""}
                    onChange={(event) => {
                        const value = event.target.value.trim();
                        change({ item: value.length > 0 ? value : undefined });
                    }}
                />
            </div>
            <FilterChips
                chips={chips}
                onClearAll={() =>
                    change({ project: undefined, actor: undefined, what: undefined, item: undefined, since: undefined })
                }
            />
            {changes.isError && <ReadError error={changes.error} onRetry={() => void changes.refetch()} />}
            {changes.isPending ? (
                <LoadingRows />
            ) : changes.data === undefined ? null : rows.length === 0 ? (
                <EmptyState
                    className="py-12"
                    glyph={<History />}
                    title={filtered ? "No change matches the filters" : "No changes yet"}
                    hint={
                        filtered
                            ? "Clear a filter above to see more."
                            : "A change shows here as soon as it lands: an item made, claimed, finished or commented."
                    }
                    action={
                        filtered ? (
                            <Button
                                variant="secondary"
                                size="sm"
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
                            </Button>
                        ) : (
                            <CreateAction label="New item" prefill={{}} />
                        )
                    }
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

/**
 * One change: when, who, the item by its title (its ref quiet beside it), and what was done in the words the item's
 * own activity uses (`describeChange`), with the note it carried. Each part opens or filters what it names.
 */
function ActivityLine({ change, onActor }: { change: ChangeRow; onActor: (actor: string) => void }) {
    const bucket = changeBucket(change);
    const who = changeActorLabel(change);
    const words = describeChange({ kind: change.kind, payload: change.data }, { titles: pointedTitles(change) });
    const tone = words.tone ?? (bucket === "fixed" || bucket === "reopened" ? "warn" : undefined);
    const note = words.meta !== undefined && words.meta.length > 0 ? words.meta : undefined;

    return (
        <li className="work-row" data-change={change.seq} data-bucket={bucket}>
            {/* The same setting as an item's activity ("Times in the activity"), the exact time on hover (w_nig6fpfp). */}
            <EventTime
                at={change.ts}
                label="Changed"
                setting="activity"
                className="work-count w-24 flex-none whitespace-nowrap"
            />
            <button
                type="button"
                className="flex w-40 min-w-0 flex-none text-start text-[0.75rem] hover:underline"
                aria-label={`Only the changes of ${who}`}
                onClick={() => onActor(change.session ?? change.actor)}
            >
                <WorkerName who={changeWho(change)} />
            </button>
            <Link
                to="/p/$project"
                params={{ project: change.project }}
                search={{ item: change.item }}
                className="flex min-w-0 max-w-[45%] shrink items-baseline gap-2 overflow-hidden hover:underline"
                title={change.title ?? change.item}
            >
                <span className="min-w-0 truncate">{change.title ?? change.item}</span>
                <span className="work-ref flex-none">{change.item}</span>
            </Link>
            <span
                className={cn(
                    "min-w-0 flex-1 truncate text-[0.75rem]",
                    tone !== undefined ? toneClass(tone) : "text-muted-foreground"
                )}
                title={note !== undefined ? `${words.title}\n${note}` : words.title}
                data-change-words
            >
                {words.pairing !== undefined ? <PairedWords pairing={change.pairing ?? words.pairing} /> : words.title}
                {note !== undefined && <span className="text-muted-foreground"> · {note}</span>}
            </span>
            <span className="hidden w-28 flex-none justify-end md:flex">
                <LabelChip kind="project" value={change.project} />
            </span>
        </li>
    );
}
