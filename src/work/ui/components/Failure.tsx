/**
 * The failed read and the failed write, one family on every screen (W-05): the same danger tone, the same glyph, the
 * words of what was lost and why, and the one word "Retry" for the second try.
 * - `ReadError`: a read that failed. Over the rows of an earlier read it is one short line and the rows stay in view
 *   (`kept`); with nothing read yet it stands in their place.
 * - `InlineError`: a write (or a small read) that failed, in place beside or under the control that failed; the
 *   screen and what was typed stay.
 */
import { OFFLINE_REASON, WorkCallError, WorkOfflineError } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import {
    createContext,
    type ReactNode,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";

/** What an unreachable server's failed write adds: the typed words stay where they were typed, or only the next step. */
const KEPT_TYPED = "What you typed stays here; try again when it is back.";
const TRY_AGAIN = "Try again when it is back.";

/**
 * What a failure says to a person: a refused write is "Not saved:" and the store's own words; a server that cannot be
 * reached says what it lost itself ("Not saved", "Not read"); a plain sentence (a check of the form) stays as it is.
 * `typed` is false where nothing was typed (a drag, a button, a pick): the words then promise no kept text (Y-04).
 */
export function failureWords(
    error: unknown,
    verb: "saved" | "read" | "sent" | "started" = "saved",
    typed = true
): string {
    if (!(error instanceof Error)) {
        return String(error);
    }

    if (error instanceof WorkOfflineError) {
        return error.kind === "write" ? `${error.message} ${typed ? KEPT_TYPED : TRY_AGAIN}` : error.message;
    }

    return /^Not \w+:/.test(error.message) ? error.message : `Not ${verb}: ${error.message}`;
}

/**
 * Why a write was refused, without what was lost: the store's own words (its diagnostics), the unreachable server's
 * cause alone, or the failure's message. A line that already says "Not saved" puts it after, so it says that once.
 */
export function refusalWords(error: unknown): string {
    if (error instanceof WorkCallError) {
        return error.diagnostics.map((diagnostic) => diagnostic.message).join(" ") || error.message;
    }

    if (error instanceof WorkOfflineError) {
        return error.reason;
    }

    return error instanceof Error ? error.message : String(error);
}

/** Retry of a mutation's last call, for its error line; none while it runs or before its first call. */
export function retryOf<V>(mutation: {
    variables: V | undefined;
    isPending: boolean;
    mutate: (variables: V) => void;
}): (() => void) | undefined {
    const last = mutation.variables;
    return last === undefined || mutation.isPending ? undefined : () => mutation.mutate(last);
}

function FailureGlyph() {
    return <CircleAlert aria-hidden="true" className="size-3.5 flex-none self-center" data-failure-glyph="" />;
}

function RetryButton({ onRetry }: { onRetry: () => void }) {
    return (
        <button type="button" className="work-link text-xs" onClick={onRetry}>
            Retry
        </button>
    );
}

/** A read as a query gives it: its failure, the data of an earlier read that stays on screen, when that came, and a read again. */
export interface FailedRead {
    error: unknown;
    data: unknown;
    dataUpdatedAt: number;
    refetch: () => unknown;
}

/** A read as a page holds it: a query, with whether its last try failed. */
interface ReadState extends FailedRead {
    isError: boolean;
}

/**
 * The reads of one page as one failed read (Z-01): the first failure, rows kept when a failed read still shows an
 * earlier answer, the oldest of those answers, and a read again of every failed one. Undefined when none failed.
 */
export function failedReads(reads: readonly ReadState[]): FailedRead | undefined {
    const failed = reads.filter((one) => one.isError);
    const kept = failed.filter((one) => one.data !== undefined);

    if (failed.length === 0) {
        return undefined;
    }

    return {
        error: failed[0].error,
        data: kept.length > 0 ? kept : undefined,
        dataUpdatedAt: kept.length > 0 ? Math.min(...kept.map((one) => one.dataUpdatedAt)) : 0,
        refetch: () => {
            for (const one of failed) {
                void one.refetch();
            }
        },
    };
}

interface ReadErrorBase {
    /** What could not be read, as the page names it: "The calendar", "The timeline". Absent: the reason stands alone. */
    what?: string;
    /** Absent where nothing can read again; with `read`, the query's own read again. */
    onRetry?: () => void;
    className?: string;
}

/**
 * Either the failure itself (`error`, with `kept` when the rows of an earlier read stay under the line), or the query
 * itself (`read`), which says whether its rows stay, from when, and how to read again (Y-01).
 */
export type ReadErrorProps = ReadErrorBase &
    ({ error: unknown; kept?: boolean; read?: undefined } | { read: FailedRead; error?: undefined; kept?: undefined });

/** The lead of a failure's words ("Not read: ", "Not saved: "), for a line that says what was lost in its own words. */
const LOST_LEAD = /^Not \w+: /;

function stopped(text: string): string {
    return /[.!?]$/.test(text) ? text : `${text}.`;
}

/**
 * The words of a failed read. Over the rows of an earlier read the line says they stay and from when (the time of that
 * read, else "the last read"); with nothing read yet it says only what failed, and never that the screen kept anything.
 * The reason is a sentence of its own.
 */
export function readErrorWords(input: {
    what?: string | undefined;
    error: unknown;
    kept?: boolean | undefined;
    keptAt?: number | undefined;
}): { lead: string; detail?: string } {
    const words = failureWords(input.error, "read");
    const rest = stopped(words.replace(LOST_LEAD, ""));
    const reason = rest.length === 0 ? rest : rest[0].toUpperCase() + rest.slice(1);
    const since =
        input.keptAt !== undefined && input.keptAt > 0
            ? formatDate(new Date(input.keptAt).toISOString(), "dayTime")
            : "the last read";

    if (input.what === undefined) {
        // The same shape as a named read: what was lost and from when, then the reason as its own sentence (Z-04).
        return input.kept === true
            ? { lead: `Not read again; this is from ${since}.`, detail: reason }
            : { lead: words };
    }

    return {
        lead:
            input.kept === true
                ? `${input.what} could not be read again; this is from ${since}.`
                : `${input.what} could not be read.`,
        detail: reason,
    };
}

/** The reads of one region that failed again because the server is away, and the one line that speaks for them. */
interface AwayScope {
    add: (id: symbol, mark: { current: HTMLElement | null }, retry: () => void) => () => void;
    first: () => symbol | undefined;
    retryAll: () => void;
    subscribe: (listener: () => void) => () => void;
}

function createAwayScope(): AwayScope {
    const lines = new Map<symbol, { mark: { current: HTMLElement | null }; retry: () => void }>();
    const listeners = new Set<() => void>();
    const tell = (): void => {
        for (const listener of listeners) {
            listener();
        }
    };

    return {
        add: (id, mark, retry) => {
            lines.set(id, { mark, retry });
            tell();
            return () => {
                lines.delete(id);
                tell();
            };
        },
        // The line highest on the page speaks: the order of the document, not the order the reads failed in.
        first: () => {
            let top: symbol | undefined;
            let topMark: HTMLElement | null = null;

            for (const [id, line] of lines) {
                const here = line.mark.current;
                const above =
                    here !== null &&
                    topMark !== null &&
                    (topMark.compareDocumentPosition(here) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;

                if (top === undefined || above) {
                    top = id;
                    topMark = here;
                }
            }

            return top;
        },
        retryAll: () => {
            for (const line of [...lines.values()]) {
                line.retry();
            }
        },
        subscribe: (listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
}

const AwayScopeContext = createContext<AwayScope | undefined>(undefined);

function subscribeNothing(): () => void {
    return () => {};
}

/**
 * A region whose reads share one failure line while the server is away: the page, an item's panel (Z-01). With the
 * server away every read of a page fails again at once, and each kept its rows under a line of its own (19 on the
 * Overview). Inside a region only the highest such line shows, and its Retry reads all of them again. A read that
 * failed for another reason, and a first read that failed, keep their own line.
 */
export function ReadFailureScope({ children }: { children: ReactNode }) {
    const [scope] = useState(createAwayScope);
    return <AwayScopeContext.Provider value={scope}>{children}</AwayScopeContext.Provider>;
}

export function ReadError(props: ReadErrorProps) {
    const { what, className } = props;
    const read = props.read;
    const error = read !== undefined ? read.error : props.error;
    const kept = read !== undefined ? read.data !== undefined : props.kept === true;
    const words = readErrorWords({
        what,
        error,
        kept,
        keptAt: read !== undefined && kept ? read.dataUpdatedAt : undefined,
    });
    const onRetry = props.onRetry ?? (read === undefined ? undefined : () => void read.refetch());
    const scope = useContext(AwayScopeContext);
    const away = scope !== undefined && kept && unreachable(error);
    const [id] = useState(() => Symbol("read-error"));
    const mark = useRef<HTMLDivElement>(null);
    const retry = useRef(onRetry);

    useEffect(() => {
        retry.current = onRetry;
    });

    useLayoutEffect(() => {
        if (scope === undefined || !away) {
            return;
        }

        return scope.add(id, mark, () => retry.current?.());
    }, [scope, away, id]);

    const first = useSyncExternalStore(
        scope?.subscribe ?? subscribeNothing,
        () => scope?.first(),
        () => undefined
    );
    const retryAll = away ? scope?.retryAll : undefined;

    // Another line of this region already says that the server is away: this read keeps its rows and adds no line.
    if (away && first !== undefined && first !== id) {
        return <div ref={mark} hidden data-read-error="quiet" />;
    }

    return (
        <div
            ref={mark}
            role="alert"
            className={cn(
                "flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs",
                kept ? "px-[var(--work-pad-x)] py-1" : "work-note",
                className
            )}
            data-read-error={kept ? "kept" : "empty"}
        >
            <p
                className={cn(
                    "work-tone-danger m-0 inline-flex items-baseline gap-1.5",
                    !kept && what !== undefined && "font-medium"
                )}
            >
                <FailureGlyph />
                {words.lead}
            </p>
            {words.detail !== undefined && <p className="m-0 text-muted-foreground">{words.detail}</p>}
            {onRetry !== undefined && <RetryButton onRetry={retryAll ?? onRetry} />}
        </div>
    );
}

/** A failure that never reached the server: an unreachable server's error, or a page's code the browser could not fetch. */
function unreachable(error: unknown): boolean {
    return (
        error instanceof WorkOfflineError ||
        (error instanceof TypeError &&
            /dynamically imported module|Importing a module script failed|Failed to fetch/.test(error.message))
    );
}

/**
 * A page that could not be drawn, in the page area under the shell (Y-03): the sidebar, the bar and the other pages stay,
 * and the page says why it is missing, with Retry. The router shows it for every route (router.tsx).
 */
export function PageError({ error, reset }: ErrorComponentProps) {
    const router = useRouter();
    const offline = unreachable(error);

    return (
        <div
            role="alert"
            className="work-note flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs"
            data-page-error=""
        >
            <p className="work-tone-danger m-0 inline-flex items-baseline gap-1.5 font-medium">
                <FailureGlyph />
                {offline ? "This page could not be loaded." : "This page could not be shown."}
            </p>
            <p className="m-0 text-muted-foreground">{offline ? OFFLINE_REASON : stopped(refusalWords(error))}</p>
            <RetryButton
                onRetry={() => {
                    reset();
                    void router.invalidate();
                }}
            />
        </div>
    );
}

export function InlineError({
    error,
    onRetry,
    verb = "saved",
    typed = true,
    className,
}: {
    error: unknown;
    onRetry?: () => void;
    verb?: "saved" | "read" | "sent" | "started";
    /** False under a control with nothing typed (a verb button): the line does not promise to keep words. */
    typed?: boolean;
    className?: string;
}) {
    if (error === null || error === undefined) {
        return null;
    }

    const words = failureWords(error, verb, typed);

    return (
        <p
            className={cn("mt-1 flex flex-wrap items-baseline gap-x-2 text-xs work-tone-danger", className)}
            role="alert"
            data-inline-error=""
        >
            <span className="inline-flex items-baseline gap-1.5">
                <FailureGlyph />
                {words}
            </span>
            {onRetry !== undefined && <RetryButton onRetry={onRetry} />}
        </p>
    );
}
