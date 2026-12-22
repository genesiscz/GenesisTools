import { failedReads, ReadError } from "@app/work/ui/components/Failure";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { LoadingRows } from "@app/work/ui/components/notes";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { CreateAction } from "@app/work/ui/features/create";
import { WAIT_KIND_LABEL, waitSaid } from "@app/work/ui/features/detail/waits-model";
import { workQuery } from "@app/work/ui/lib/hooks";
import { labelWords } from "@app/work/ui/lib/labels";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import { ITEM_STATES, isOneOf } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import { UserRound } from "lucide-react";
import { useMemo } from "react";
import { byProject, MY_WORK_TAB_LABEL, MY_WORK_TABS, type MyWorkTab, myWork } from "./needs-model";

const OUTLINE_LIMIT = 20000;
const CREATED_LIMIT = 500;

const TAB_EMPTY: Record<MyWorkTab, string> = {
    active: "You hold no active item. Claim one with A on a row, or pick one that is ready to start.",
    asked: "Nothing waits for you. An item shows here when its Waiting for names owner or me.",
    waits: "No agent waits for your confirm.",
    created: "Nothing you created is open.",
    spotted: "Nothing you spotted is open.",
};

export interface MyWorkPageProps {
    tab: MyWorkTab;
    onTab: (tab: MyWorkTab) => void;
}

/** Everything for the owner across projects (M2-8): what you hold, what waits for you, what you created or spotted. */
export function MyWorkPage({ tab, onTab }: MyWorkPageProps) {
    const outline = useQuery(workQuery("outline", { all: true, depth: 32, limit: OUTLINE_LIMIT }));
    const created = useQuery(workQuery("changes", { actor: "owner", kinds: ["created"], limit: CREATED_LIMIT }));
    // One line for the page's two reads (Z-01).
    const pageRead = failedReads([outline, created]);
    const mine = useMemo(() => {
        const all = new Set<string>();
        const spotted = new Set<string>();

        for (const change of created.data?.changes ?? []) {
            all.add(change.item);

            if (
                change.data !== null &&
                typeof change.data === "object" &&
                Reflect.get(change.data, "state") === "spotted"
            ) {
                spotted.add(change.item);
            }
        }

        return { created: all, spotted };
    }, [created.data]);
    const tabs = useMemo(() => (outline.data ? myWork(outline.data.nodes, mine) : undefined), [outline.data, mine]);

    // Created and Spotted come from the changes read: until it answers they have no count, not zero.
    const known = (value: (typeof MY_WORK_TABS)[number]): boolean =>
        (value !== "created" && value !== "spotted") || created.data !== undefined;

    return (
        <div className="flex flex-col" data-my-work>
            <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
                <h1 className="text-base font-medium">My work</h1>
                <SegmentedControl
                    label="Show"
                    value={tab}
                    onValueChange={(next) => {
                        const picked = MY_WORK_TABS.find((value) => value === next);

                        if (picked !== undefined) {
                            onTab(picked);
                        }
                    }}
                    options={MY_WORK_TABS.map((value) => ({
                        value,
                        label:
                            tabs === undefined || !known(value)
                                ? MY_WORK_TAB_LABEL[value]
                                : `${MY_WORK_TAB_LABEL[value]} ${tabs[value].length}`,
                    }))}
                />
            </header>
            {pageRead !== undefined && <ReadError what="My work" read={pageRead} />}
            {tabs === undefined || !known(tab) ? (
                outline.isError || created.isError ? null : (
                    <LoadingRows />
                )
            ) : tabs[tab].length === 0 ? (
                <EmptyState
                    className="py-12"
                    glyph={<UserRound />}
                    title="Nothing here"
                    hint={TAB_EMPTY[tab]}
                    action={
                        tab === "active" ? (
                            <Link to="/all" search={{ ready: true }} className="work-link">
                                Pick one that is ready to start
                            </Link>
                        ) : tab === "created" ? (
                            <CreateAction label="New item" prefill={{}} />
                        ) : undefined
                    }
                />
            ) : (
                byProject(tabs[tab]).map(([project, nodes]) => (
                    <section key={project} className="pt-3" aria-label={project} data-project={project}>
                        <div className="flex h-7 items-center gap-2 px-[var(--work-pad-x)]">
                            <Link
                                to="/p/$project"
                                params={{ project }}
                                className="inline-flex min-w-0 text-[0.8125rem] font-medium hover:underline"
                            >
                                <LabelChip kind="project" value={project} />
                            </Link>
                            <span className="work-count">{nodes.length}</span>
                        </div>
                        <div className="work-rows border-t border-[var(--work-hairline)]">
                            {nodes.map((node) => (
                                <MyWorkRow key={node.ref} node={node} showWait={tab === "asked"} />
                            ))}
                        </div>
                    </section>
                ))
            )}
            {(tab === "created" || tab === "spotted") && (created.data?.changes.length ?? 0) >= CREATED_LIMIT && (
                <p className="px-[var(--work-pad-x)] py-2 text-[0.75rem] text-muted-foreground">
                    Counted from your last {CREATED_LIMIT} created items.
                </p>
            )}
        </div>
    );
}

function MyWorkRow({ node, showWait }: { node: OutlineNode; showWait: boolean }) {
    const { settings } = useWorkSettings();
    const state = isOneOf(ITEM_STATES, node.state) ? node.state : "open";

    return (
        <Link
            to="/p/$project"
            params={{ project: node.project }}
            search={{ item: node.ref }}
            className="work-row"
            data-item={node.ref}
        >
            <StateGlyph state={node.state} />
            <span className="work-glyph" title={labelWords("type", node.type)}>
                <LabelIcon kind="type" value={node.type} />
            </span>
            <span className="work-ref">{node.ref}</span>
            <span className="work-row-title" title={node.title}>
                {node.title}
            </span>
            {showWait && node.waiting !== undefined && (
                <span className="work-count flex flex-none items-baseline gap-1 whitespace-nowrap" data-wait="">
                    <span title={waitSaid(node.waiting)}>{WAIT_KIND_LABEL[node.waiting.what].toLowerCase()} ·</span>
                    <TimeCell at={node.waiting.since} kind="waitingSince" state={state} options={settings.time} />
                </span>
            )}
            {node.due !== undefined && (
                <span className="work-count flex flex-none items-baseline gap-1 whitespace-nowrap">
                    due <TimeCell at={node.due} kind="due" state={state} options={settings.time} />
                </span>
            )}
            <TimeCell
                at={node.updatedTs}
                kind="updated"
                state={state}
                options={settings.time}
                className="work-count w-20 flex-none whitespace-nowrap text-end"
            />
        </Link>
    );
}
