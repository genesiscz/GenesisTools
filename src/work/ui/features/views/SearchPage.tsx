/**
 * Search every project (M2-20): the matched items grouped by project, the words marked in the title, a part of the
 * text around the first match, and the chains each item sits in (recheck of, follow-up of, duplicate of; M3-34).
 * Typed operators (tag:perf, severity:high, is:ready) filter like the list's search field.
 */
import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { parseQueryOperators } from "@app/work/ui/features/filters/filters";
import { allOutlineParams } from "@app/work/ui/features/grid/data";
import { useItem, workQuery } from "@app/work/ui/lib/hooks";
import { outlineParams, refineOutline } from "@app/work/ui/lib/outline";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { stateFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import { Input } from "@ui/arc/input/input";
import { useEffect, useMemo, useState } from "react";
import { PinButton } from "./PinButton";
import { ProjectSelect, useOpenItem, WithDetail } from "./parts";
import {
    chainLinks,
    chainWords,
    highlightParts,
    queryWords,
    resultsByProject,
    snippetOf,
    type TextPart,
} from "./search-model";

export interface SearchPageSearch {
    q?: string;
    project?: string;
    closed?: boolean;
    item?: string;
}

/** The results that read their text and links at once; more come with "Show the text of more". */
const DETAIL_STEP = 30;
const TYPE_PAUSE_MS = 250;

export function SearchPage({
    search,
    onSearchChange,
}: {
    search: SearchPageSearch;
    onSearchChange: (patch: Partial<SearchPageSearch>) => void;
}) {
    const [typed, setTyped] = useState(search.q ?? "");
    const [detailed, setDetailed] = useState(DETAIL_STEP);
    const onOpenItem = useOpenItem((item) => onSearchChange({ item }));
    const { patch, rest } = parseQueryOperators(search.q ?? "");
    const words = queryWords(rest);
    const asked = (search.q ?? "").trim().length > 0;

    // The address follows the field after a short pause, so each letter is not a read.
    useEffect(() => {
        const timer = window.setTimeout(() => {
            const next = typed.trim() === "" ? undefined : typed;

            if (next !== search.q) {
                onSearchChange({ q: next });
            }
        }, TYPE_PAUSE_MS);
        return () => window.clearTimeout(timer);
    }, [typed, search.q, onSearchChange]);

    const filters: WorkSearch = { ...patch, q: rest === "" ? undefined : rest, closed: search.closed };
    const params = search.project === undefined ? allOutlineParams(filters) : outlineParams(search.project, filters);
    const outline = useQuery({
        ...workQuery("outline", params),
        enabled: asked,
        placeholderData: keepPreviousData,
    });
    const groups = useMemo(
        () => (outline.data === undefined ? [] : resultsByProject(refineOutline(outline.data, filters).nodes)),
        [outline.data, search.q, search.closed]
    );
    const total = groups.reduce((sum, group) => sum + group.nodes.length, 0);
    let index = 0;

    return (
        <div className="work-page">
            <h1 className="sr-only">Search every project</h1>
            <div className="work-bar">
                <div className="min-w-[18rem] flex-1">
                    <Input
                        label="Search every project"
                        type="search"
                        value={typed}
                        placeholder="Words, a ref, tag:perf, severity:high, is:ready"
                        autoFocus
                        onChange={(event) => setTyped(event.currentTarget.value)}
                        onKeyDown={(event) => {
                            if (event.key === "Enter") {
                                onSearchChange({ q: typed.trim() === "" ? undefined : typed });
                            }
                        }}
                    />
                </div>
                <ProjectSelect value={search.project} onChange={(project) => onSearchChange({ project })} />
                <Checkbox
                    label="Done and dropped too"
                    checked={search.closed === true}
                    onCheckedChange={(on) => onSearchChange({ closed: on === true ? true : undefined })}
                />
                {asked && outline.data !== undefined && (
                    <span className="work-count" aria-live="polite">
                        {total === 1 ? "1 item" : `${total} items`} in{" "}
                        {groups.length === 1 ? "1 project" : `${groups.length} projects`}
                        {outline.data.truncated ? ", cut at the read limit" : ""}
                        {outline.isFetching ? ", updating" : ""}
                    </span>
                )}
            </div>
            <WithDetail item={search.item} onClose={() => onSearchChange({ item: undefined })} onOpenItem={onOpenItem}>
                <div className="work-scroll" data-search-results="">
                    {!asked ? (
                        <p className="work-note">
                            Type words to search the titles, the text and the refs of every project. Operators narrow
                            it: tag:perf, -tag:old, severity:high, state:active, is:ready, is:blocked.
                        </p>
                    ) : outline.error !== null ? (
                        <ErrorNote error={outline.error} />
                    ) : outline.data === undefined ? (
                        <LoadingRows />
                    ) : total === 0 ? (
                        <p className="work-note">
                            Nothing matches "{search.q}".{" "}
                            {search.closed === true ? "" : "Done and dropped items are left out; tick them in."}
                        </p>
                    ) : (
                        groups.map((group) => (
                            <section key={group.project} aria-label={group.project} className="pb-4">
                                <h2 className="flex items-baseline gap-2 border-b border-[var(--work-hairline)] pb-1 text-[0.8125rem] font-medium">
                                    <Link to="/p/$project" params={{ project: group.project }} className="work-link">
                                        {group.project}
                                    </Link>
                                    <span className="work-count">{group.nodes.length}</span>
                                </h2>
                                <ol className="m-0 list-none p-0">
                                    {group.nodes.map((node) => {
                                        const detailedRow = index < detailed;
                                        index += 1;
                                        return (
                                            <ResultRow
                                                key={node.ref}
                                                node={node}
                                                words={words}
                                                detailed={detailedRow}
                                                current={search.item === node.ref}
                                                onOpen={onOpenItem}
                                            />
                                        );
                                    })}
                                </ol>
                            </section>
                        ))
                    )}
                    {asked && total > detailed && (
                        <button type="button" className="work-link" onClick={() => setDetailed((n) => n + DETAIL_STEP)}>
                            Show the text of {Math.min(DETAIL_STEP, total - detailed)} more
                        </button>
                    )}
                </div>
            </WithDetail>
        </div>
    );
}

function Marked({ parts }: { parts: TextPart[] }) {
    return (
        <>
            {parts.map((part, at) =>
                part.hit ? (
                    <mark
                        key={at}
                        className="rounded-sm bg-[color-mix(in_oklch,var(--primary)_28%,transparent)] px-0.5 text-inherit"
                    >
                        {part.text}
                    </mark>
                ) : (
                    <span key={at}>{part.text}</span>
                )
            )}
        </>
    );
}

interface ResultRowProps {
    node: OutlineNode;
    words: string[];
    /** Reads the text and the references of the item. */
    detailed: boolean;
    current: boolean;
    onOpen: (ref: string) => void;
}

function ResultRow({ node, words, detailed, current, onOpen }: ResultRowProps) {
    const type = typeFace(node.type);
    const state = stateFace(node.state);
    const TypeIcon = type.icon;

    return (
        <li className="flex flex-col gap-0.5 border-b border-[var(--work-hairline)] py-2" data-result={node.ref}>
            <div className="flex min-w-0 items-center gap-2 text-[0.8125rem]">
                <TypeIcon aria-label={type.label} className={`size-3.5 flex-none ${toneClass(type.tone)}`} />
                <span className="work-ref flex-none">
                    <Marked parts={highlightParts(node.ref, words)} />
                </span>
                <button
                    type="button"
                    className="min-w-0 truncate text-left font-medium hover:underline"
                    aria-current={current ? "true" : undefined}
                    data-peek-ref={node.ref}
                    title={node.title}
                    onClick={() => onOpen(node.ref)}
                >
                    <Marked parts={highlightParts(node.title, words)} />
                </button>
                <span className={`flex-none text-xs ${toneClass(state.tone)}`}>{state.label}</span>
                {node.tags.length > 0 && (
                    <span className="truncate text-xs text-muted-foreground">
                        <Marked parts={highlightParts(node.tags.join(", "), words)} />
                    </span>
                )}
                <span className="ml-auto flex-none">
                    <PinButton kind="item" pinRef={node.ref} label={node.title} />
                </span>
            </div>
            {detailed && <ResultDetail itemRef={node.ref} words={words} onOpen={onOpen} />}
        </li>
    );
}

function ResultDetail({ itemRef, words, onOpen }: { itemRef: string; words: string[]; onOpen: (ref: string) => void }) {
    const shown = useItem(itemRef);

    if (shown.data === undefined) {
        return null;
    }

    const body = shown.data.item.body ?? "";
    const snippet = body.trim() === "" ? undefined : snippetOf(body, words);
    const links = chainLinks(shown.data.refs);

    return (
        <>
            {snippet !== undefined && (
                <p
                    className="m-0 pl-6 text-xs leading-5 text-muted-foreground"
                    data-snippet={snippet.hit ? "hit" : "start"}
                >
                    <Marked parts={highlightParts(snippet.text, words)} />
                </p>
            )}
            {links.length > 0 && (
                <p className="m-0 flex flex-wrap gap-x-3 pl-6 text-xs" data-chain="">
                    {links.map((link) => (
                        <span key={`${link.direction}:${link.kind}:${link.ref}`}>
                            <span className="text-muted-foreground">{chainWords(link)} </span>
                            <button
                                type="button"
                                className="work-ref hover:underline"
                                data-peek-ref={link.ref}
                                onClick={() => onOpen(link.ref)}
                            >
                                {link.ref}
                            </button>
                        </span>
                    ))}
                </p>
            )}
        </>
    );
}
