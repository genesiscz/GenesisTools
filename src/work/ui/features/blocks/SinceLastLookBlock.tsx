/**
 * What changed since this browser last looked (M2-10, M3-8): the others' changes per kind, each a link to the activity
 * page filtered to it, the items they touched, and "Mark all as seen". Every number carries its unit (W-07).
 */

import { LabelChip } from "@app/work/ui/components/LabelChip";
import { CHANGE_BUCKET_FACE, CHANGE_BUCKETS, digestOf } from "@app/work/ui/features/activity/activity-model";
import { useSeenCursor } from "@app/work/ui/features/activity/seen";
import { formatDate } from "@app/work/ui/lib/dates";
import { workQuery } from "@app/work/ui/lib/hooks";
import { formatCount } from "@genesiscz/utils/format";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { BlockFrame, type BlockProps, MORE_CLASS } from "./BlockFrame";

/** The most changes one digest reads; a fuller journal is counted from its newest lines, and says so. */
const DIGEST_LIMIT = 500;

export function SinceLastLookBlock({ project }: BlockProps) {
    const { cursor, since, markSeen } = useSeenCursor();
    const changes = useQuery({
        ...workQuery("changes", {
            since: since ?? 0,
            limit: DIGEST_LIMIT,
            ...(project !== undefined ? { project } : {}),
        }),
        enabled: since !== undefined,
    });
    const digest = useMemo(() => (changes.data ? digestOf(changes.data.changes) : undefined), [changes.data]);
    const sinceLabel = cursor !== undefined ? formatDate(cursor.ts, "dayTime") : "the last day";
    const sinceParam = typeof since === "number" ? String(since) : since;
    const scope = {
        ...(sinceParam !== undefined ? { since: sinceParam } : {}),
        ...(project !== undefined ? { project } : {}),
    };
    const head = changes.data?.head;
    const cut = (changes.data?.changes.length ?? 0) >= DIGEST_LIMIT;
    const projects = digest === undefined ? [] : Object.entries(digest.projects).sort(([, a], [, b]) => b - a);

    return (
        <BlockFrame
            id="since-last-look"
            entries={digest?.lines}
            rows={CHANGE_BUCKETS.length}
            error={changes.error}
            onRetry={() => void changes.refetch()}
            entryKey={(line) => line.bucket}
            renderEntry={(line) => (
                <Link
                    to="/activity"
                    search={{ what: line.bucket, ...scope }}
                    className="work-row gap-2 px-0 hover:underline"
                    data-digest-bucket={line.bucket}
                >
                    <span className="work-count w-8 flex-none text-end text-foreground">{line.count}</span>
                    <span className="min-w-0 truncate">
                        {line.count === 1
                            ? (CHANGE_BUCKET_FACE[line.bucket].one ?? CHANGE_BUCKET_FACE[line.bucket].label)
                            : CHANGE_BUCKET_FACE[line.bucket].label}
                    </span>
                    {line.items !== line.count && (
                        <span className="work-count flex-none">on {formatCount(line.items, "item")}</span>
                    )}
                </Link>
            )}
            countText={digest === undefined ? undefined : formatCount(digest.items, "item")}
            more={
                <Link to="/activity" search={scope} className={MORE_CLASS}>
                    All changes
                </Link>
            }
            actions={
                head !== undefined && (
                    <button type="button" className={MORE_CLASS} onClick={() => markSeen(head)} data-mark-seen>
                        Mark all as seen
                    </button>
                )
            }
            footer={
                digest !== undefined && (
                    <div
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-[0.75rem] text-muted-foreground"
                        data-digest-since
                    >
                        <span>
                            {digest.total === 0 ? "Nothing changed" : `${formatCount(digest.items, "item")} changed`}{" "}
                            since {sinceLabel}
                            {digest.own > 0 &&
                                `; ${formatCount(digest.own, "change")} of your own ${digest.own === 1 ? "is" : "are"} not counted`}
                            {cut && `; counted from the newest ${DIGEST_LIMIT} changes only`}
                        </span>
                        {project === undefined &&
                            projects.length > 1 &&
                            projects.map(([name, count]) => (
                                <Link
                                    key={name}
                                    to="/activity"
                                    search={{ ...scope, project: name }}
                                    className="inline-flex items-center gap-1 hover:underline"
                                    data-digest-project={name}
                                >
                                    <LabelChip kind="project" value={name} />
                                    <span className="work-count text-foreground">{formatCount(count, "item")}</span>
                                </Link>
                            ))}
                    </div>
                )
            }
            empty={`Nothing changed since ${sinceLabel}.`}
            emptyAction={
                <Link to="/activity" search={project === undefined ? {} : { project }} className={MORE_CLASS}>
                    Show the whole activity
                </Link>
            }
        />
    );
}
