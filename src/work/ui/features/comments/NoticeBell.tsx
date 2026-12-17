/**
 * The bell in the top bar (M3-22): changes to the items you watch and comments that mention you, since you last
 * looked, and one quiet note when a new one arrives. Settings → Notices turns either kind off; the server's widget
 * and banner rules are not part of it.
 */

import { useSessions } from "@app/work/ui/components/pickers/data";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { workerWords } from "@app/work/ui/components/worker-words";
import { parseSeen, type SeenCursor } from "@app/work/ui/features/activity/activity-model";
import { formatDate } from "@app/work/ui/lib/dates";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { SafeJSON } from "@genesiscz/utils/json";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Button } from "@ui/vitrinka/atoms/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { Bell } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { noticesOf } from "./notices";
import { useWatchScope } from "./watched";

const NOTICES_KEY = "gt-work-notices-seen:v1";
const FIRST_LOOK_MS = 24 * 60 * 60 * 1000;
const CHANGES_READ = 200;
const SHOWN = 30;
const TITLES_READ = 10;

function useNoticeCursor() {
    const [cursor, setCursor] = useState<SeenCursor | undefined>(undefined);
    const [loaded, setLoaded] = useState(false);
    const [firstLook] = useState(() => new Date(Date.now() - FIRST_LOOK_MS).toISOString());

    useEffect(() => {
        try {
            setCursor(parseSeen(localStorage.getItem(NOTICES_KEY)));
        } catch (error) {
            console.debug("[work] the last look at the notices is not readable", error);
        }

        setLoaded(true);
    }, []);

    const markSeen = useCallback((head: number) => {
        const next: SeenCursor = { seq: head, ts: new Date().toISOString() };
        setCursor(next);

        try {
            localStorage.setItem(NOTICES_KEY, SafeJSON.stringify(next));
        } catch (error) {
            console.debug("[work] the last look at the notices was not kept", error);
        }
    }, []);

    return { since: !loaded ? undefined : (cursor?.seq ?? firstLook), markSeen };
}

export function NoticeBell() {
    const [settings] = useWorkSettings();
    const rules = settings.notify;
    const on = rules.watched || rules.mentions;
    const navigate = useNavigate();
    const sessions = useSessions();
    const [open, setOpen] = useState(false);
    const { since, markSeen } = useNoticeCursor();
    const watch = useWatchScope(rules.watched);
    const changes = useQuery({
        ...workQuery("changes", { since: since ?? 0, limit: CHANGES_READ }),
        enabled: on && since !== undefined,
    });
    const notices = useMemo(
        () => (changes.data !== undefined && on ? noticesOf(changes.data.changes, watch.scope, rules) : []),
        [changes.data, watch.scope, rules, on]
    );
    const unknown = [...new Set(notices.map((notice) => notice.item))]
        .filter((ref) => !watch.titles.has(ref))
        .slice(0, TITLES_READ);
    const reads = useQueries({
        queries: unknown.map((ref) => ({ ...workQuery("show", { ref }), retry: false, enabled: open })),
    });
    const titleOf = (ref: string): string | undefined =>
        watch.titles.get(ref)?.title ?? reads[unknown.indexOf(ref)]?.data?.item.title;
    const toasted = useRef<number | null>(null);

    // A notice that arrives while the page is open gets one quiet note; the ones there at the first read do not.
    useEffect(() => {
        if (changes.data === undefined) {
            return;
        }

        const newest = notices[0]?.seq ?? 0;

        if (toasted.current === null) {
            toasted.current = newest;
            return;
        }

        const seenUpTo = toasted.current;
        const fresh = notices.filter((notice) => notice.seq > seenUpTo);

        if (fresh.length === 0) {
            return;
        }

        toasted.current = newest;
        const first = fresh[0];
        // The note names who by name, as the rows of the bell do.
        const who = workerWords(first.who, sessions.data);
        toast(
            fresh.length === 1
                ? first.reason === "mention"
                    ? `${who} mentioned you`
                    : `${who}: ${first.what}`
                : `${fresh.length} new notices`,
            {
                id: "work-notice",
                duration: 5000,
                description: fresh.length === 1 ? (titleOf(first.item) ?? first.item) : undefined,
                action: {
                    label: "Open",
                    onClick: () => void navigate({ to: "/item/$ref", params: { ref: first.item } }),
                },
            }
        );
    }, [notices, changes.data, sessions.data]);

    const count = notices.length;
    const head = changes.data?.head;

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button
                    size="sm"
                    variant="ghost"
                    className="relative px-1.5"
                    aria-label={on ? `Notices: ${count} new` : "Notices are off"}
                    title={on ? `${count} new: watched items and mentions of you` : "Notices are off"}
                    data-e2e="work-notice-bell"
                >
                    <Bell className="size-4" aria-hidden="true" />
                    {count > 0 && (
                        <span
                            className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-[0.625rem] leading-4 text-primary-foreground"
                            data-notice-count={count}
                        >
                            {count > 99 ? "99+" : count}
                        </span>
                    )}
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-96 p-0">
                <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                    <p className="text-[0.8125rem] font-medium">Notices</p>
                    <Link to="/settings" className="work-link py-0 text-xs" onClick={() => setOpen(false)}>
                        Settings
                    </Link>
                    {count > 0 && head !== undefined && (
                        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => markSeen(head)}>
                            Mark all as seen
                        </Button>
                    )}
                </div>
                {!on ? (
                    <p className="px-3 py-3 text-xs text-muted-foreground">
                        Notices are off. Turn on watched items or mentions in Settings.
                    </p>
                ) : count === 0 ? (
                    <p className="px-3 py-3 text-xs text-muted-foreground">
                        {changes.isPending
                            ? "Reading the changes…"
                            : "Nothing new. Watch an item with the eye in its bar, or wait for an @owner mention."}
                    </p>
                ) : (
                    <>
                        <ul
                            className="m-0 flex max-h-96 list-none flex-col overflow-y-auto p-1"
                            aria-label="New notices"
                        >
                            {notices.slice(0, SHOWN).map((notice) => (
                                <li key={notice.seq}>
                                    <Link
                                        to="/item/$ref"
                                        params={{ ref: notice.item }}
                                        className="flex flex-col gap-0.5 rounded px-2 py-1.5 text-start hover:bg-muted"
                                        onClick={() => setOpen(false)}
                                        data-notice={notice.reason}
                                    >
                                        <span className="flex min-w-0 items-center gap-2 text-[0.8125rem]">
                                            <span className="min-w-0 truncate">
                                                {titleOf(notice.item) ?? notice.item}
                                            </span>
                                            <span className="ml-auto flex-none text-[0.6875rem] text-muted-foreground">
                                                {notice.reason === "mention" ? "mentions you" : "watched"}
                                            </span>
                                        </span>
                                        <span className="flex min-w-0 gap-2 text-[0.75rem] text-muted-foreground">
                                            {/* No gap: the colon sits right after the name (Y-12). */}
                                            <span className="flex min-w-0 items-baseline">
                                                <WorkerName who={notice.who} className="flex-none" />
                                                <span className="min-w-0 truncate">: {notice.what}</span>
                                            </span>
                                            <span
                                                className="ml-auto flex-none"
                                                title={formatDate(notice.ts, "dayTime")}
                                            >
                                                {formatDate(notice.ts, "relative")}
                                            </span>
                                        </span>
                                    </Link>
                                </li>
                            ))}
                        </ul>
                        {/* The list shows the newest few; the rest is on the activity page, from the same last look. */}
                        {notices.length > SHOWN && since !== undefined && (
                            <Link
                                to="/activity"
                                search={{ since: String(since) }}
                                className="work-link block border-t border-[var(--work-hairline)] px-3 py-2 text-xs"
                                onClick={() => setOpen(false)}
                            >
                                {notices.length - SHOWN} more: every change since your last look, on the activity page
                            </Link>
                        )}
                    </>
                )}
            </PopoverContent>
        </Popover>
    );
}
