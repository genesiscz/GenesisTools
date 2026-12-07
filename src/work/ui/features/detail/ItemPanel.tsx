/**
 * The detail of one item in three hosts: beside the view (drawer), on its own page, or over the view (modal). The
 * host is the vitrinka record frame; inside it, in the spec's order: the path above, the head and the state, the
 * properties, the text and the acceptance, the children, the references, the pointers and pairings, one feed of
 * activity, and the raw JSON.
 */
import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { WorkCallError } from "@app/work/ui/lib/api";
import type { ItemPanelProps } from "@app/work/ui/lib/contracts";
import { useItem, useWorkWrite } from "@app/work/ui/lib/hooks";
import { toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { SafeJSON } from "@genesiscz/utils/json";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { Link } from "@tanstack/react-router";
import { Breadcrumb } from "@ui/arc/breadcrumb/breadcrumb";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { EmptyState } from "@ui/vitrinka/layout/empty-state";
import { RecordFlow, RecordHost, RecordHostClose, RecordTitle } from "@ui/vitrinka/layout/record-host";
import { Section } from "@ui/vitrinka/layout/section";
import { Copy, FileQuestion, SquareArrowOutUpRight } from "lucide-react";
import { useSyncExternalStore } from "react";
import { Activity } from "./Activity";
import { Children } from "./Children";
import { Pairings, Pointers } from "./Outside";
import { Properties } from "./Properties";
import { InlineText } from "./parts";
import { References } from "./References";
import { StateControl } from "./StateControl";
import { TextBlock } from "./TextBlock";

const CRUMB_CHARS = 40;

function noop(): void {}

function subscribeNothing(): () => void {
    return noop;
}

/**
 * False on the server and in the first render of the page in the browser, true after. The record frame builds its
 * portal from the document, so the server cannot render it; the panel waits for the browser.
 */
function useInBrowser(): boolean {
    return useSyncExternalStore(
        subscribeNothing,
        () => true,
        () => false
    );
}

function isMissing(error: unknown): boolean {
    return error instanceof WorkCallError && error.diagnostics.some((diagnostic) => diagnostic.code === "NOT_FOUND");
}

export function ItemPanel({ itemRef, host, onClose, onOpenItem }: ItemPanelProps) {
    const shown = useItem(itemRef);
    const inBrowser = useInBrowser();
    const close = onClose ?? noop;
    const data = shown.data;
    const label = data === undefined ? `Item ${itemRef}` : `${typeFace(data.item.type).label} · ${data.item.title}`;

    if (!inBrowser) {
        return <LoadingRows />;
    }

    return (
        <RecordHost
            mode={host}
            label={label}
            push={host === "drawer"}
            className={cn(host === "drawer" && "h-full")}
            stepKey={itemRef}
            onPop={close}
            onClose={close}
            bar={<PanelBar itemRef={itemRef} data={data} host={host} closable={onClose !== undefined} />}
            data-e2e="work-item-panel"
        >
            {shown.isPending ? (
                <LoadingRows />
            ) : shown.isError ? (
                isMissing(shown.error) ? (
                    <EmptyState
                        glyph={<FileQuestion className="size-6" />}
                        title={`No item ${itemRef}`}
                        hint="It was removed, or the link names an item of another store. Pick an item in the tree or the list to open it here."
                        action={
                            onClose !== undefined ? (
                                <Button size="sm" variant="secondary" onClick={onClose}>
                                    Close
                                </Button>
                            ) : undefined
                        }
                    />
                ) : (
                    <ErrorNote error={shown.error} />
                )
            ) : (
                <ItemDetail data={shown.data} onOpenItem={onOpenItem} />
            )}
        </RecordHost>
    );
}

function PanelBar({
    itemRef,
    data,
    host,
    closable,
}: {
    itemRef: string;
    data: ShowResult | undefined;
    host: ItemPanelProps["host"];
    closable: boolean;
}) {
    const face = data === undefined ? undefined : typeFace(data.item.type);
    const Icon = face?.icon;

    return (
        <div className="work-bar">
            {Icon !== undefined && face !== undefined && (
                <span className={cn("work-glyph", toneClass(face.tone))} title={face.label}>
                    <Icon className="size-3.5" />
                </span>
            )}
            <span className="work-ref">{itemRef}</span>
            <IconButton
                size="sm"
                aria-label="Copy the ref"
                icon={<Copy className="size-3.5" />}
                onClick={() => {
                    navigator.clipboard.writeText(itemRef).catch((error: unknown) => {
                        console.debug("[work detail] the clipboard refused the ref", error);
                    });
                }}
            />
            <span className="ml-auto" />
            {host !== "page" && (
                <Link to="/item/$ref" params={{ ref: itemRef }} className="work-link inline-flex items-center gap-1">
                    <SquareArrowOutUpRight className="size-3.5" />
                    Open as page
                </Link>
            )}
            {closable && <RecordHostClose />}
        </div>
    );
}

function ItemDetail({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    const item = data.item;
    const face = typeFace(item.type);
    const Icon = face.icon;
    const edit = useWorkWrite("edit");
    const save = (patch: { title?: string; body?: string | null; acceptance?: string | null }) =>
        edit.mutateAsync({ params: { ref: item.id, ...patch }, call: { project: item.project } });
    // The path above only: the title stands right under it. A long title is cut, so the path stays one line.
    const crumbs = data.ancestors.map((row) => ({
        label: row.title.length > CRUMB_CHARS ? `${row.title.slice(0, CRUMB_CHARS - 1)}…` : row.title,
        onClick: () => onOpenItem(row.ref),
    }));

    return (
        <RecordFlow className="flex flex-col gap-6 px-4 py-4" data-item={item.id}>
            <div className="flex flex-col gap-2">
                {data.ancestors.length > 0 && (
                    <div data-field="ancestors" className="min-w-0 text-xs">
                        <Breadcrumb items={crumbs} ariaLabel="Path above this item" />
                    </div>
                )}
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className={cn("inline-flex items-center gap-1", toneClass(face.tone))} data-field="type-head">
                        <Icon className="size-3.5" />
                        {face.label}
                    </span>
                    <span className="work-ref">{item.id}</span>
                </div>
                <RecordTitle data-e2e="work-item-title">
                    <InlineText
                        label="Title"
                        value={item.title}
                        placeholder="No title"
                        onSave={(title) => save({ title })}
                    />
                </RecordTitle>
                <StateControl itemRef={item.id} state={item.state} project={item.project} />
            </div>

            <Section title="Properties">
                <Properties data={data} onOpenItem={onOpenItem} />
            </Section>

            <Section title="Text">
                <TextBlock
                    label="Text"
                    field="body"
                    value={item.body}
                    empty="No text yet. Edit to write what this item is about."
                    onSave={(body) => save({ body })}
                />
            </Section>

            <Section title="Acceptance">
                <TextBlock
                    label="Acceptance"
                    field="acceptance"
                    value={item.acceptance}
                    empty="No acceptance yet. Edit to write what done means."
                    onSave={(acceptance) => save({ acceptance })}
                />
            </Section>

            <Section title="Children" count={data.children.length > 0 ? data.children.length : undefined}>
                <Children data={data} onOpenItem={onOpenItem} />
            </Section>

            <Section title="References">
                <References data={data} onOpenItem={onOpenItem} />
            </Section>

            <Section title="Pointers" count={data.pointers.length > 0 ? data.pointers.length : undefined}>
                <Pointers data={data} />
            </Section>

            <Section title="Pairings">
                <Pairings data={data} />
            </Section>

            <Section title="Activity" count={data.log.length}>
                <Activity data={data} />
            </Section>

            <details className="text-xs" data-section="raw">
                <summary className="cursor-default text-muted-foreground">Raw JSON</summary>
                <pre className="mt-2 max-h-96 overflow-auto rounded border border-[var(--work-hairline)] p-2 font-mono text-[0.6875rem]">
                    {SafeJSON.stringify(data, { strict: true }, 2)}
                </pre>
            </details>
        </RecordFlow>
    );
}
