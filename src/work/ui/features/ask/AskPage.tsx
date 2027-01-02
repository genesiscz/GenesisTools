/**
 * One question to everything on this Mac: the notes, the work items, the agent sessions, the meetings, the mail and
 * Teams. It shows the passages with their place; a model writes an answer only when the owner asks for one.
 */
import { BackendMarkdown } from "@app/work/ui/components/BackendLink";
import { InlineError } from "@app/work/ui/components/Failure";
import { Fold } from "@app/work/ui/components/Fold";
import { Marked } from "@app/work/ui/components/MarkedText";
import { LoadingRows } from "@app/work/ui/components/notes";
import { MARKDOWN_CLASS, MARKDOWN_HEADING_OFFSET } from "@app/work/ui/features/detail/parts";
import { formatDate } from "@app/work/ui/lib/dates";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Input } from "@ui/arc/input/input";
import { Button } from "@ui/vitrinka/atoms/button";
import { useEffect, useState } from "react";
import { type BrainResults, callBrain, itemRefOf, markedParts } from "./brain";

type Found = BrainResults["ask"];
type Passage = Found["passages"][number];
type Source = BrainResults["sources"][number];

const HEADING = "m-0 border-b border-[var(--work-hairline)] pb-1 text-[0.8125rem] font-medium";
const QUIET = "m-0 text-xs text-muted-foreground";
const SOURCES = ["brain", "sources"] as const;

export function AskPage({ question, onAsk }: { question: string | undefined; onAsk: (question?: string) => void }) {
    const [typed, setTyped] = useState(question ?? "");
    const asked = question !== undefined;
    const found = useQuery({
        queryKey: ["brain", "ask", question],
        queryFn: ({ signal }) => callBrain("ask", { question }, signal),
        enabled: asked,
        staleTime: 60_000,
        retry: false,
    });
    const written = useMutation({ mutationFn: (text: string) => callBrain("answer", { question: text }) });
    const { reset } = written;
    const client = useQueryClient();
    const changed = typed.trim() !== question?.trim();
    const looking = found.isFetching && !changed;
    // A search of his own: the answer before it, and the passages it named, go.
    const look = () => {
        reset();
        void found.refetch();
    };

    // A question typed over the one in flight drops that request, and what it would have shown.
    const type = (value: string) => {
        setTyped(value);

        if (value.trim() !== question?.trim()) {
            if (written.isPending) {
                reset();
            }

            if (found.isFetching) {
                void client.cancelQueries({ queryKey: ["brain", "ask", question], exact: true });
            }
        }
    };

    // The answer reads the same search again, and its numbers name the passages of that read.
    const shown = written.data?.found ?? found.data;

    // The question of a link, or of Back, fills the field; an answer belongs to its own question.
    useEffect(() => {
        setTyped(question ?? "");
        reset();
    }, [question, reset]);

    return (
        <div className="work-page">
            <h1 className="sr-only">Ask everything on this Mac</h1>
            <form
                className="work-bar py-3"
                onSubmit={(event) => {
                    event.preventDefault();
                    const next = typed.trim();

                    if (next === question && !found.isFetching) {
                        look();
                    } else {
                        onAsk(next === "" ? undefined : next);
                    }
                }}
            >
                <div className="mx-auto flex w-full max-w-[calc(64rem_-_2*var(--work-pad-x))] flex-wrap items-end gap-3">
                    <div className="min-w-0 flex-1 basis-64">
                        <Input
                            label="Ask everything on this Mac"
                            type="search"
                            value={typed}
                            placeholder="What did we say about the price of hosting?"
                            autoFocus
                            onChange={(event) => type(event.currentTarget.value)}
                        />
                    </div>
                    <Button
                        type="submit"
                        size="sm"
                        variant="primary"
                        className="h-10"
                        disabled={typed.trim() === "" || looking}
                    >
                        {looking ? "Looking…" : "Ask"}
                    </Button>
                </div>
            </form>
            <div className="work-scroll w-full">
                <div className="flex flex-col gap-5" data-ask="">
                    {!asked ? (
                        <Start />
                    ) : found.data === undefined || shown === undefined ? (
                        found.error !== null ? (
                            <InlineError error={found.error} verb="read" typed={false} onRetry={look} />
                        ) : found.fetchStatus === "idle" ? (
                            <p className={QUIET}>Ask again to look for this question.</p>
                        ) : (
                            <div>
                                <p className={QUIET} role="status">
                                    Looking through every place at once. It takes some seconds, 20 at most.
                                </p>
                                <LoadingRows />
                            </div>
                        )
                    ) : (
                        <>
                            {/* A failed refresh keeps the passages of the last good read, so it says that they are old. */}
                            {found.error !== null && (
                                <InlineError error={found.error} verb="read" typed={false} onRetry={look} />
                            )}
                            <Written
                                ready={found.data.passages.length > 0}
                                result={written.data}
                                error={written.error}
                                busy={written.isPending}
                                onWrite={() => written.mutate(found.data.question)}
                            />
                            <Passages found={shown} />
                            <LookedAt sources={shown.sources} />
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}

function Written(props: {
    ready: boolean;
    result: BrainResults["answer"] | undefined;
    error: Error | null;
    busy: boolean;
    onWrite: () => void;
}) {
    const { ready, result, error, busy, onWrite } = props;

    if (!ready) {
        return null;
    }

    if (result === undefined) {
        return (
            <div className="flex flex-wrap items-center gap-3" data-ask-write="">
                <Button size="sm" aria-busy={busy} disabled={busy} onClick={onWrite}>
                    {busy ? "Writing…" : "Write an answer"}
                </Button>
                <p className={QUIET}>
                    A subscription model reads the passages that you let models read, and names the passage of each
                    fact.
                </p>
                {error !== null && <InlineError error={error} verb="read" typed={false} />}
            </div>
        );
    }

    const { answer } = result;
    return (
        <section aria-label="The answer" className="flex flex-col gap-3" data-ask-answer="">
            {answer.text === null ? (
                <p className="m-0 text-[0.8125rem]">{answer.note}</p>
            ) : (
                <BackendMarkdown md={answer.text} className={MARKDOWN_CLASS} headingOffset={MARKDOWN_HEADING_OFFSET} />
            )}
            {answer.text !== null && !answer.enough && (
                <p className={QUIET}>The passages do not answer the question in full.</p>
            )}
            {answer.closed !== null && <p className={QUIET}>{answer.closed}</p>}
            {answer.by !== null && (
                <p className={QUIET}>Written by {answer.by}. The numbers name the passages below.</p>
            )}
        </section>
    );
}

function Passages({ found }: { found: Found }) {
    const labels = new Map(found.sources.map(({ id, label }) => [id, label]));

    if (found.passages.length === 0) {
        return <p className="work-note">Nothing holds the words {found.words.join(", ")}.</p>;
    }

    return (
        <section aria-label="What was found">
            {found.weak && <p className={QUIET}>Each of these holds less than half of the question.</p>}
            <ol className="m-0 list-none p-0">
                {found.passages.map((passage) => (
                    <PassageRow
                        key={passage.n}
                        passage={passage}
                        source={labels.get(passage.source) ?? passage.source}
                        words={found.words}
                    />
                ))}
            </ol>
        </section>
    );
}

function PassageRow({ passage, source, words }: { passage: Passage; source: string; words: readonly string[] }) {
    const { n, title, text, by, at, project, url, command } = passage;
    const ref = itemRefOf(url);
    const name = <Marked parts={markedParts(title, words)} />;
    const face = "min-w-0 text-left font-medium [overflow-wrap:anywhere]";
    const facts = [source, by, project, at === null ? null : formatDate(at, "day")].filter((fact) => fact !== null);

    return (
        <li className="flex min-w-0 flex-col gap-0.5 border-b border-[var(--work-hairline)] py-2" data-passage={n}>
            <div className="flex min-w-0 items-baseline gap-2 text-[0.8125rem]">
                <span className="work-ref flex-none">[{n}]</span>
                {ref !== null ? (
                    <Link to="/item/$ref" params={{ ref }} className={`${face} hover:underline`}>
                        {name}
                    </Link>
                ) : url !== null ? (
                    <a href={url} className={`${face} hover:underline`}>
                        {name}
                    </a>
                ) : (
                    <span className={face}>{name}</span>
                )}
            </div>
            <p className={`${QUIET} pl-7`}>{facts.join(" · ")}</p>
            {text !== "" && text !== title && (
                <p className="m-0 pl-7 text-[0.8125rem] [overflow-wrap:anywhere]">
                    <Marked parts={markedParts(text, words)} />
                </p>
            )}
            {url === null && command !== null && (
                <code className="pl-7 text-xs text-muted-foreground [overflow-wrap:anywhere]">{command}</code>
            )}
        </li>
    );
}

function LookedAt({ sources }: { sources: Found["sources"] }) {
    return (
        <section aria-label="Where it looked">
            <h2 className={HEADING}>Where it looked</h2>
            <ul className="m-0 list-none p-0 pt-1">
                {sources.map(({ id, label, state, note }) => (
                    <li key={id} className="text-xs text-muted-foreground" data-looked={state}>
                        <span className="text-foreground">{label}</span>: {note}
                    </li>
                ))}
            </ul>
        </section>
    );
}

/** The line of the notes while they are closed. */
function notesWords({ data, error }: { data: BrainResults["notes"] | undefined; error: Error | null }): string {
    if (data === undefined) {
        return error === null ? "Reading them…" : "They cannot be read now.";
    }

    if (data.off) {
        return "Your notes are off.";
    }

    if (data.folder === null) {
        return "What you work for, what is yours and who the people are. Not made yet.";
    }

    const { length } = data.notes;
    return length === 0
        ? "Nothing is written yet."
        : `${length === 1 ? "1 note" : `${length} notes`}, and a question reads them too.`;
}

/** The line of the places while they are closed: how many a question reads, and how many of them a model. */
function placesWords(sources: readonly Source[] | undefined): string {
    if (sources === undefined) {
        return "Reading the places…";
    }

    const on = sources.filter((source) => source.on);

    if (on.length === 0) {
        return "No place is on, so a question finds nothing.";
    }

    const open = on.filter((source) => source.models);
    return `${on.length} of ${sources.length} places. A model that writes an answer may read ${open.length === on.length ? "all of them" : `${open.length} of them`}.`;
}

/** The page before a question: the owner's notes, and what may be read. */
function Start() {
    const client = useQueryClient();
    const notes = useQuery({ queryKey: ["brain", "notes"], queryFn: () => callBrain("notes", {}), retry: false });
    const start = useMutation({
        mutationFn: () => callBrain("start", {}),
        onSuccess: () => client.invalidateQueries({ queryKey: ["brain"] }),
    });
    const turn = useMutation({
        mutationFn: (on: boolean) => callBrain("use", { source: "notes", on }),
        onSuccess: () => client.invalidateQueries({ queryKey: ["brain"] }),
    });
    const [open, setOpen] = useState(false);
    const off = notes.data?.off === true;

    return (
        <>
            <p className={QUIET}>
                Ask in Czech or English. Fixed rules find the passages with the words of your question, and nothing
                leaves this Mac until you want an answer in words.
            </p>
            <div className="divide-y divide-[var(--work-hairline)] border-y border-[var(--work-hairline)]">
                <Places />
                <Fold
                    title="Your notes"
                    summary={notesWords(notes)}
                    heading
                    open={open}
                    onOpenChange={setOpen}
                    // Notes that are not made yet have nothing to turn on or off.
                    control={
                        (off || notes.data?.folder != null) && (
                            <Switch
                                checked={!off}
                                disabled={turn.isPending}
                                onCheckedChange={(on) => turn.mutate(on)}
                                aria-label={off ? "Turn your notes on" : "Turn your notes off"}
                            />
                        )
                    }
                    status={turn.error !== null && <InlineError error={turn.error} typed={false} />}
                >
                    <div className="flex flex-col gap-3">
                        {notes.error !== null && <InlineError error={notes.error} verb="read" typed={false} />}
                        {off && <p className={QUIET}>Turn them on, and they show here and a question reads them.</p>}
                        {!notes.data?.off && notes.data?.folder === null && (
                            <div className="flex flex-col items-start gap-2">
                                <p className={QUIET}>
                                    Four notes in your vault say what you work for, what is yours, who the people are
                                    and how you write. A question reads them too, and an agent that starts on an item is
                                    told to read them.
                                </p>
                                <Button size="sm" disabled={start.isPending} onClick={() => start.mutate()}>
                                    Make the notes
                                </Button>
                                {start.error !== null && <InlineError error={start.error} typed={false} />}
                            </div>
                        )}
                        {!notes.data?.off && notes.data?.folder != null && notes.data.notes.length === 0 && (
                            <p className={QUIET}>Nothing is written yet in {notes.data.folder}.</p>
                        )}
                        {notes.data?.notes.map(({ path, text }) => (
                            <BackendMarkdown
                                key={path}
                                md={text}
                                className={MARKDOWN_CLASS}
                                headingOffset={MARKDOWN_HEADING_OFFSET}
                            />
                        ))}
                        {notes.data !== undefined && notes.data.notes.length > 0 && notes.data.empty.length > 0 && (
                            <p className={QUIET}>Still empty: {notes.data.empty.join(", ")}.</p>
                        )}
                    </div>
                </Fold>
            </div>
        </>
    );
}

function Places() {
    const sources = useQuery({ queryKey: SOURCES, queryFn: () => callBrain("sources", {}), retry: false });
    const [open, setOpen] = useState(false);

    if (sources.error !== null) {
        return <InlineError error={sources.error} verb="read" typed={false} />;
    }

    return (
        <Fold
            title="What a question reads"
            summary={placesWords(sources.data)}
            heading
            open={open}
            onOpenChange={setOpen}
        >
            <ul className="m-0 list-none p-0">
                {sources.data?.map((source) => (
                    <PlaceRow key={source.id} source={source} />
                ))}
            </ul>
        </Fold>
    );
}

function PlaceRow({ source }: { source: Source }) {
    const client = useQueryClient();
    const change = useMutation({
        mutationFn: (params: { on?: boolean; models?: boolean }) => callBrain("use", { source: source.id, ...params }),
        onSuccess: (row) => {
            client.setQueryData<Source[]>(SOURCES, (rows) => rows?.map((old) => (old.id === row.id ? row : old)));

            if (row.id === "notes") {
                void client.invalidateQueries({ queryKey: ["brain", "notes"] });
            }
        },
    });

    return (
        <li
            className="flex flex-wrap items-center gap-x-6 gap-y-1 border-b border-[var(--work-hairline)] py-2 last:border-b-0"
            data-place={source.id}
        >
            <div className="min-w-0 flex-1 basis-72">
                <p className="m-0 text-[0.8125rem] font-medium">{source.label}</p>
                <p className={QUIET}>It reads {source.reads}.</p>
                {change.error !== null && <InlineError error={change.error} typed={false} />}
            </div>
            <label className="flex items-center gap-2 text-xs">
                <Switch
                    checked={source.on}
                    disabled={change.isPending}
                    onCheckedChange={(on) => change.mutate({ on })}
                    aria-label={`Read ${source.label}`}
                />
                Read it
            </label>
            <label className="flex items-center gap-2 text-xs">
                <Switch
                    checked={source.models}
                    disabled={change.isPending || !source.on}
                    onCheckedChange={(models) => change.mutate({ models })}
                    aria-label={`Let a model read ${source.label}`}
                />
                A model may read it
            </label>
        </li>
    );
}
