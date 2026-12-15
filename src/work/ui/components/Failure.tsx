/**
 * The failed read and the failed write, one family on every screen (W-05): the same danger tone, the same glyph, the
 * words of what was lost and why, and the one word "Retry" for the second try.
 * - `ReadError`: a read that failed. Over the rows of an earlier read it is one short line and the rows stay in view
 *   (`kept`); with nothing read yet it stands in their place.
 * - `InlineError`: a write (or a small read) that failed, in place beside or under the control that failed; the
 *   screen and what was typed stay.
 */
import { WorkCallError, WorkOfflineError } from "@app/work/ui/lib/api";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { CircleAlert } from "lucide-react";

/**
 * What a failure says to a person: a refused write is "Not saved:" and the store's own words; a server that cannot be
 * reached says what it lost itself ("Not saved", "Not read"); a plain sentence (a check of the form) stays as it is.
 */
export function failureWords(error: unknown, verb: "saved" | "read" = "saved"): string {
    if (!(error instanceof Error)) {
        return String(error);
    }

    return error instanceof WorkOfflineError || /^Not \w+:/.test(error.message)
        ? error.message
        : `Not ${verb}: ${error.message}`;
}

/** The store's own words for a refused write (its diagnostics); a failure that is not the store's keeps its message. */
export function refusalWords(error: unknown): string {
    if (error instanceof WorkCallError) {
        return error.diagnostics.map((diagnostic) => diagnostic.message).join(" ") || error.message;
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

export interface ReadErrorProps {
    /** What could not be read, as the page names it: "The calendar", "The timeline". Absent: the reason stands alone. */
    what?: string;
    error: unknown;
    /** Absent where nothing can read again. */
    onRetry?: () => void;
    /** The rows of an earlier read stay under this line. */
    kept?: boolean;
    className?: string;
}

export function ReadError({ what, error, onRetry, kept = false, className }: ReadErrorProps) {
    // Under a line that already says what was not read, the reason goes without its own "Not read:".
    const reason = failureWords(error, "read");
    const detail = what === undefined ? reason : reason.replace(/^Not \w+: /, "");

    return (
        <div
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
                {what === undefined
                    ? detail
                    : kept
                      ? `${what} could not be read again; what shows is from the last read.`
                      : `${what} could not be read.`}
            </p>
            {what !== undefined && <p className="m-0 text-muted-foreground">{detail}</p>}
            {onRetry !== undefined && <RetryButton onRetry={onRetry} />}
        </div>
    );
}

/** The clause of an unreachable server's write words (`OFFLINE_WORDS` in lib/api.ts) that promises the typed words. */
const KEPT_TYPED = /What you typed stays here; try again when it is back\./;

export function InlineError({
    error,
    onRetry,
    verb = "saved",
    typed = true,
    className,
}: {
    error: unknown;
    onRetry?: () => void;
    verb?: "saved" | "read";
    /** False under a control with nothing typed (a verb button): the line does not promise to keep words. */
    typed?: boolean;
    className?: string;
}) {
    if (error === null || error === undefined) {
        return null;
    }

    const words = failureWords(error, verb);

    return (
        <p
            className={cn("mt-1 flex flex-wrap items-baseline gap-x-2 text-xs work-tone-danger", className)}
            role="alert"
            data-inline-error=""
        >
            <span className="inline-flex items-baseline gap-1.5">
                <FailureGlyph />
                {typed ? words : words.replace(KEPT_TYPED, "Try again when it is back.")}
            </span>
            {onRetry !== undefined && <RetryButton onRetry={onRetry} />}
        </p>
    );
}
