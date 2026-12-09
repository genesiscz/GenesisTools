import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { WAIT_KIND_LABEL, waitAge, waitSaid } from "@app/work/ui/features/detail/waits-model";
import { formatDate } from "@app/work/ui/lib/dates";
import { workQuery } from "@app/work/ui/lib/hooks";
import { toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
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
    active: "You hold no active item. Pick a row in any view and press A to claim it.",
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
                            tabs === undefined
                                ? MY_WORK_TAB_LABEL[value]
                                : `${MY_WORK_TAB_LABEL[value]} ${tabs[value].length}`,
                    }))}
                />
            </header>
            {outline.isError && <ErrorNote error={outline.error} />}
            {created.isError && <ErrorNote error={created.error} />}
            {tabs === undefined ? (
                <LoadingRows />
            ) : tabs[tab].length === 0 ? (
                <EmptyState className="py-12" glyph={<UserRound />} title="Nothing here" hint={TAB_EMPTY[tab]} />
            ) : (
                byProject(tabs[tab]).map(([project, nodes]) => (
                    <section key={project} className="pt-3" aria-label={project} data-project={project}>
                        <div className="flex h-7 items-center gap-2 px-[var(--work-pad-x)]">
                            <Link
                                to="/p/$project"
                                params={{ project }}
                                className="text-[0.8125rem] font-medium hover:underline"
                            >
                                {project}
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
    const face = typeFace(node.type);
    const Icon = face.icon;

    return (
        <Link
            to="/p/$project"
            params={{ project: node.project }}
            search={{ item: node.ref }}
            className="work-row"
            data-item={node.ref}
        >
            <StateGlyph state={node.state} />
            <span className="work-glyph" title={face.label}>
                <Icon className={cn("size-3.5", toneClass(face.tone))} />
            </span>
            <span className="work-ref">{node.ref}</span>
            <span className="work-row-title" title={node.title}>
                {node.title}
            </span>
            {showWait && node.waiting !== undefined && (
                <span className="work-count flex-none whitespace-nowrap" title={waitSaid(node.waiting)} data-wait="">
                    {WAIT_KIND_LABEL[node.waiting.what].toLowerCase()} · {waitAge(node.waiting.since)}
                </span>
            )}
            {node.due !== undefined && (
                <span className="work-count flex-none whitespace-nowrap" title={`Due ${node.due}`}>
                    due {formatDate(node.due, "relative")}
                </span>
            )}
            <span className="work-count w-20 flex-none whitespace-nowrap text-end" title={node.updatedTs}>
                {formatDate(node.updatedTs, "relative")}
            </span>
        </Link>
    );
}
