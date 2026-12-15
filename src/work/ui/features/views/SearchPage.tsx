/**
 * Search every project (M2-20): the matched items grouped by project, the words marked in the title, a part of the
 * text around the first match, and the chains each item sits in (recheck of, follow-up of, duplicate of; M3-34).
 * Typed operators (tag:perf, severity:high, is:ready) filter like the list's search field.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { ItemPath } from "@app/work/ui/components/ItemPath";
import { type PathStep, pathSteps } from "@app/work/ui/components/item-path";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { Marked } from "@app/work/ui/components/MarkedText";
import { LoadingRows } from "@app/work/ui/components/notes";
import { BlockGrid, type BlockId, rememberSearch } from "@app/work/ui/features/blocks";
import { parseQueryOperators } from "@app/work/ui/features/filters/filters";
import { allOutlineParams } from "@app/work/ui/features/grid/data";
import { useItem, workQuery } from "@app/work/ui/lib/hooks";
import { labelWords } from "@app/work/ui/lib/labels";
import { outlineParams, refineOutline } from "@app/work/ui/lib/outline";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { stateFace, toneClass } from "@app/work/ui/lib/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import { Input } from "@ui/arc/input/input";
import { useEffect, useMemo, useRef, useState } from "react";
import { PinButton } from "./PinButton";
import { ProjectSelect, useOpenItem, WithDetail } from "./parts";
import { chainLinks, chainWords, highlightParts, queryWords, resultsByProject, snippetOf } from "./search-model";

export interface SearchPageSearch {
    q?: string;
    project?: string;
    closed?: boolean;
    item?: string;
}

/** The results that read their text and links at once; more come with "Show the text of more". */
const DETAIL_STEP = 30;
const TYPE_PAUSE_MS = 250;
/** A query that stays this long and finds something joins the recent searches. */
const KEEP_AFTER_MS = 1500;

export function SearchPage({
    search,
    onSearchChange,
}: {
    search: SearchPageSearch;
    onSearchChange: (patch: Partial<SearchPageSearch>) => void;
}) {
    const [typed, setTyped] = useState(search.q ?? "");
    const [detailed, setDetailed] = useState(DETAIL_STEP);
    const { settings } = useWorkSettings();
    const openItem = useOpenItem((item) => onSearchChange({ item }));
    const { patch, rest } = parseQueryOperators(search.q ?? "");
    const words = queryWords(rest);
    const asked = (search.q ?? "").trim().length > 0;
    /** The query this page last put in the address; another one came from a link, Back or a recent search. */
    const sent = useRef(search.q);
    // Hiding the block of recent searches also stops keeping them.
    const keep = settings.blocks.search.includes("recent-searches");
    const remember = (query: string | undefined): void => {
        if (keep && query !== undefined) {
            rememberSearch(query);
        }
    };
    // Opening a result is the clearest sign that the query was the one meant.
    const onOpenItem = (ref: string): void => {
        remember(search.q);
        openItem(ref);
    };

    /** The query this page last put in the address; another one came from a link, Back or Forward. */
    const sent = useRef(search.q);

    // The address follows the field after a short pause, so each letter is not a read.
    useEffect(() => {
        const timer = window.setTimeout(() => {
            const next = typed.trim() === "" ? undefined : typed;

            if (next !== search.q) {
                sent.current = next;
                onSearchChange({ q: next });
            }
        }, TYPE_PAUSE_MS);
        return () => window.clearTimeout(timer);
    }, [typed, search.q, onSearchChange]);

    // A query from elsewhere (a recent search, Back) fills the field, so the pause above does not put the old one back.
    useEffect(() => {
        if (search.q !== sent.current) {
            sent.current = search.q;
            setTyped(search.q ?? "");
        }
    }, [search.q]);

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
    // The rows above each result come in the same read, as the path to a match; they tell look-alike titles apart.
    const byRef = useMemo(() => new Map((outline.data?.nodes ?? []).map((node) => [node.ref, node])), [outline.data]);
    const total = groups.reduce((sum, group) => sum + group.nodes.length, 0);
    const settled = outline.data !== undefined && !outline.isFetching && total > 0;

    // A query that stayed and found something is kept; typing on within a minute replaces it rather than adding one.
    useEffect(() => {
        if (!keep || !asked || !settled) {
            return;
        }

        const timer = window.setTimeout(() => rememberSearch(search.q ?? ""), KEEP_AFTER_MS);
        return () => window.clearTimeout(timer);
    }, [keep, asked, settled, search.q]);
    let index = 0;

    return (
        <div className="work-page">
            <h1 className="sr-only">Search every project</h1>
            <div className="work-bar">
                {/* The bar's controls stand in the results' column, so the field lines up with the rows under it. */}
                <div className="mx-auto flex w-full max-w-[calc(64rem_-_2*var(--work-pad-x))] flex-wrap items-center gap-3">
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
                                    const next = typed.trim() === "" ? undefined : typed;
                                    sent.current = next;
                                    onSearchChange({ q: next });
                                    remember(next);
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
            </div>
            <WithDetail item={search.item} onClose={() => onSearchChange({ item: undefined })} onOpenItem={onOpenItem}>
                <div className="work-scroll" data-search-results="">
                    {asked && outline.data !== undefined && outline.error !== null && (
                        <ReadError
                            what="The search"
                            error={outline.error}
                            onRetry={() => void outline.refetch()}
                            kept
                        />
                    )}
                    {!asked ? (
                        <SearchStart blocks={settings.blocks.search} project={search.project} onOpenItem={onOpenItem} />
                    ) : outline.data === undefined ? (
                        outline.error !== null ? (
                            <ReadError what="The search" error={outline.error} onRetry={() => void outline.refetch()} />
                        ) : (
                            <LoadingRows />
                        )
                    ) : total === 0 ? (
                        <p className="work-note">
                            Nothing matches "{search.q}".{" "}
                            {search.closed === true ? "" : "Done and dropped items are left out; tick them in."}
                        </p>
                    ) : (
                        groups.map((group) => (
                            <section key={group.project} aria-label={group.project} className="pb-4">
                                <h2 className="flex items-baseline gap-2 border-b border-[var(--work-hairline)] pb-1 text-[0.8125rem] font-medium">
                                    <Link
                                        to="/p/$project"
                                        params={{ project: group.project }}
                                        className="work-link inline-flex items-center gap-1.5"
                                    >
                                        <LabelIcon kind="project" value={group.project} className="size-3.5" />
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
                                                path={pathSteps(node, byRef)}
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

/** The page before a query (round 4): what the field takes, then the blocks the settings name, in their order. */
function SearchStart({
    blocks,
    project,
    onOpenItem,
}: {
    blocks: readonly BlockId[];
    project: string | undefined;
    onOpenItem: (ref: string) => void;
}) {
    return (
        <div className="flex flex-col gap-5" data-search-start="">
            <p className="m-0 text-xs text-muted-foreground">
                Type words to search the titles, the text and the refs of every project. Operators narrow it: tag:perf,
                -tag:old, severity:high, state:active, is:ready, is:blocked.
            </p>
            {blocks.length === 0 ? (
                <p className="m-0 text-xs text-muted-foreground">
                    No lists are chosen for this page.{" "}
                    <Link to="/settings" hash="setting-blocks-search" className="work-link inline px-0 py-0">
                        Choose the lists of this page
                    </Link>
                </p>
            ) : (
                <div className="flex flex-col gap-2">
                    <BlockGrid ids={blocks} project={project} onOpenItem={onOpenItem} />
                    <Link
                        to="/settings"
                        hash="setting-blocks-search"
                        className="work-link inline-flex self-start px-0 py-0 text-xs"
                        title="Choose the lists of the search page and their order in the settings"
                    >
                        Choose the lists of this page
                    </Link>
                </div>
            )}
        </div>
    );
}

interface ResultRowProps {
    node: OutlineNode;
    /** The items above it, the top first. */
    path: readonly PathStep[];
    words: string[];
    /** Reads the text and the references of the item. */
    detailed: boolean;
    current: boolean;
    onOpen: (ref: string) => void;
}

function ResultRow({ node, path, words, detailed, current, onOpen }: ResultRowProps) {
    const state = stateFace(node.state);

    return (
        <li className="flex flex-col gap-0.5 border-b border-[var(--work-hairline)] py-2" data-result={node.ref}>
            <div className="flex min-w-0 items-center gap-2 text-[0.8125rem]">
                <LabelIcon kind="type" value={node.type} className="size-3.5" />
                <span className="sr-only">{labelWords("type", node.type)}</span>
                <ItemLink
                    itemRef={node.ref}
                    onOpen={onOpen}
                    className="min-w-0 truncate text-left font-medium hover:underline"
                    aria-current={current ? "true" : undefined}
                    data-peek-ref={node.ref}
                    title={node.title}
                >
                    <Marked parts={highlightParts(node.title, words)} />
                </ItemLink>
                {/* The name first, the ref quiet after it, as on every other row (X-09). */}
                <span className="work-ref flex-none">
                    <Marked parts={highlightParts(node.ref, words)} />
                </span>
                <span className={`flex-none text-xs ${toneClass(state.tone)}`}>{state.label}</span>
                {node.severity !== undefined && (
                    <LabelChip kind="severity" value={node.severity} className="flex-none" />
                )}
                {node.tags.length > 0 && (
                    <span className="truncate text-xs text-muted-foreground" title={node.tags.join(", ")}>
                        <Marked parts={highlightParts(node.tags.join(", "), words)} />
                    </span>
                )}
                <span className="ml-auto flex-none">
                    <PinButton kind="item" pinRef={node.ref} label={node.title} />
                </span>
            </div>
            {/* The results stand under their project's heading, so the path starts below it; a top-level item has none (X-13). */}
            <ItemPath variant="links" steps={path} onOpen={onOpen} className="pl-6" />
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
                            <ItemLink
                                itemRef={link.ref}
                                onOpen={onOpen}
                                className="work-ref hover:underline"
                                data-peek-ref={link.ref}
                            >
                                {link.ref}
                            </ItemLink>
                        </span>
                    ))}
                </p>
            )}
        </>
    );
}
