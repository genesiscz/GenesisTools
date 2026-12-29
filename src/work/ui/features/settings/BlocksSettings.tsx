/**
 * The settings of the building blocks and the pages made of them (round 4): which blocks the overview, a project
 * page's band and the search page show, in which order, whether a project's band starts open, the rows of each block
 * before "Show all"; and, in a group of its own, the view the workload page opens with.
 */
import { BLOCK_IDS, BLOCK_LABEL, type BlockId, type BlockScreen } from "@app/work/ui/features/blocks/ids";
import { CONTROL_CLASS, ListChoice, Setting } from "@app/work/ui/features/settings/parts";
import { WORKLOAD_VIEW_LABEL, WORKLOAD_VIEWS } from "@app/work/ui/features/views/workload-model";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { Checkbox } from "@genesiscz/utils/ui/arc/checkbox/checkbox";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ArrowDown, ArrowUp } from "lucide-react";
import { Fragment } from "react";

/** The row counts the "Rows per block" choice offers. */
const BLOCK_ROWS = [3, 5, 8, 10, 15, 20] as const;

/** The names of every block, so the settings search finds a screen's row by a block it can show. */
const BLOCK_WORDS = BLOCK_IDS.map((id) => BLOCK_LABEL[id]).join(" ");

const BLOCK_SCREEN_ROWS: { screen: BlockScreen; label: string; detail: string }[] = [
    {
        screen: "overview",
        label: "Overview sections",
        detail: "The lists of the overview, under its counts and above the projects, in this order.",
    },
    {
        screen: "project",
        label: "A project's band",
        detail: "The lists of the At a glance band above a project's items (turned on in the Display menu), scoped to the project, in this order.",
    },
    {
        screen: "search",
        label: "Search page before you type",
        detail: "The lists the search page shows while its field is empty. Hiding Recent searches also stops keeping them.",
    },
];

/** The blocks of one screen: a tick shows one, the arrows move a shown one; the hidden ones follow, unticked. */
function BlockOrder({
    label,
    value,
    onChange,
}: {
    label: string;
    value: readonly BlockId[];
    onChange: (ids: BlockId[]) => void;
}) {
    const hidden = BLOCK_IDS.filter((id) => !value.includes(id));
    const move = (id: BlockId, step: -1 | 1): void => {
        const next = [...value];
        const at = next.indexOf(id);
        const to = at + step;

        if (at < 0 || to < 0 || to >= next.length) {
            return;
        }

        next[at] = next[to];
        next[to] = id;
        onChange(next);
    };

    return (
        <ol className="m-0 flex max-w-xl list-none flex-col p-0" aria-label={label}>
            {[...value, ...hidden].map((id) => {
                const at = value.indexOf(id);
                const shown = at >= 0;
                const name = BLOCK_LABEL[id];

                return (
                    <li key={id} className="flex h-7 items-center gap-2 text-[0.8125rem]" data-block-choice={id}>
                        <Checkbox
                            checked={shown}
                            aria-label={`Show ${name}`}
                            onCheckedChange={() => onChange(shown ? value.filter((one) => one !== id) : [...value, id])}
                        />
                        <span className={cn("min-w-0 flex-1 truncate", !shown && "text-muted-foreground")} title={name}>
                            {name}
                        </span>
                        {shown && (
                            <span className="flex flex-none items-center">
                                <button
                                    type="button"
                                    className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground disabled:opacity-40"
                                    aria-label={`Move ${name} up`}
                                    title={at === 0 ? `${name} is first` : `Move ${name} up`}
                                    disabled={at === 0}
                                    onClick={() => move(id, -1)}
                                >
                                    <ArrowUp aria-hidden="true" className="size-3.5" />
                                </button>
                                <button
                                    type="button"
                                    className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground disabled:opacity-40"
                                    aria-label={`Move ${name} down`}
                                    title={at === value.length - 1 ? `${name} is last` : `Move ${name} down`}
                                    disabled={at === value.length - 1}
                                    onClick={() => move(id, 1)}
                                >
                                    <ArrowDown aria-hidden="true" className="size-3.5" />
                                </button>
                            </span>
                        )}
                    </li>
                );
            })}
        </ol>
    );
}

export function BlocksSettings() {
    const { settings, updateSettings } = useWorkSettings();
    const noList = BLOCK_SCREEN_ROWS.every((row) => settings.blocks[row.screen].length === 0);

    return (
        <>
            {BLOCK_SCREEN_ROWS.map((row) => (
                <Fragment key={row.screen}>
                    <Setting
                        name={`blocks.${row.screen}`}
                        id={`setting-blocks-${row.screen}`}
                        label={row.label}
                        detail={row.detail}
                        keywords={BLOCK_WORDS}
                        wide
                    >
                        <BlockOrder
                            label={row.label}
                            value={settings.blocks[row.screen]}
                            onChange={(ids) => updateSettings({ blocks: { ...settings.blocks, [row.screen]: ids } })}
                        />
                    </Setting>
                    {row.screen === "project" && (
                        <Setting
                            name="blocks.projectOpen"
                            id="setting-blocks-projectOpen"
                            label="Show a project's band"
                            detail="Whether the At a glance band shows above a project's items. The Display menu of the toolbar turns it on and off too, and the band's Hide button turns it off."
                            keywords="at a glance band open closed fold"
                            off={settings.blocks.project.length === 0 ? "the band shows no list" : undefined}
                        >
                            <Switch
                                aria-label="Show a project's band"
                                checked={settings.blocks.projectOpen}
                                disabled={settings.blocks.project.length === 0}
                                onCheckedChange={(projectOpen) =>
                                    updateSettings({ blocks: { ...settings.blocks, projectOpen } })
                                }
                            />
                        </Setting>
                    )}
                </Fragment>
            ))}
            <Setting
                name="blocks.rows"
                label="Rows per list"
                detail="How many rows each of these lists shows before Show all."
                off={noList ? "no list is picked above" : undefined}
            >
                <select
                    aria-label="Rows per list"
                    className={CONTROL_CLASS}
                    disabled={noList}
                    value={settings.blocks.rows}
                    onChange={(event) =>
                        updateSettings({ blocks: { ...settings.blocks, rows: Number(event.currentTarget.value) } })
                    }
                >
                    {BLOCK_ROWS.map((rows) => (
                        <option key={rows} value={rows}>
                            {rows} rows
                        </option>
                    ))}
                </select>
            </Setting>
        </>
    );
}

/** The workload page's own settings: the view it opens with. */
export function WorkloadSettings() {
    const { settings, updateSettings } = useWorkSettings();

    return (
        <Setting
            name="workload.view"
            label="Workload opens with"
            detail="The view of the workload page when its address names none. Not estimated and Not planned work without hours."
        >
            <ListChoice
                label="Workload opens with"
                list={WORKLOAD_VIEWS}
                labels={WORKLOAD_VIEW_LABEL}
                value={settings.workload.view}
                onChange={(view) => updateSettings({ workload: { view } })}
            />
        </Setting>
    );
}
