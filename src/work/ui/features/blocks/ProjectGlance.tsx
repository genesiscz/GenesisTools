import { useWorkSettings } from "@app/work/ui/lib/settings";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { Link } from "@tanstack/react-router";
import { BlockGrid } from "./BlockGrid";
import { BLOCK_LABEL } from "./ids";

/**
 * A project page's band of blocks above its list (round 4, principle 27). It left the page for the overview (D27), so
 * it draws only while `blocks.projectOpen` is on; the Display menu of the toolbar turns it on.
 */
export function ProjectGlance({ project, onOpenItem }: { project: string; onOpenItem: (ref: string) => void }) {
    const [settings, write] = useWorkSettings();
    const ids = settings.blocks.project;

    if (ids.length === 0 || !settings.blocks.projectOpen) {
        return null;
    }

    return (
        <section
            className="flex-none border-b border-[var(--work-hairline)]"
            aria-label="At a glance"
            data-project-glance
        >
            <div className="flex items-center gap-2 px-[var(--work-pad-x)] py-1 text-[0.8125rem]">
                <span className="flex-none font-medium">At a glance</span>
                <span
                    className="min-w-0 flex-1 truncate text-[0.75rem] text-muted-foreground"
                    title={ids.map((id) => BLOCK_LABEL[id]).join(", ")}
                >
                    {ids.map((id) => BLOCK_LABEL[id]).join(" · ")}
                </span>
                <button
                    type="button"
                    className="work-link flex-none px-1.5 py-0.5 text-xs"
                    onClick={() => write({ blocks: { ...settings.blocks, projectOpen: false } }, "global")}
                    data-glance-toggle
                >
                    Hide
                </button>
                <Link
                    to="/settings"
                    hash="setting-blocks-project"
                    className="work-link flex-none px-1.5 py-0.5 text-xs"
                    title="Choose the lists of this band and their order in the settings"
                >
                    Choose
                </Link>
            </div>
            <div className="max-h-[45svh] overflow-y-auto px-[var(--work-pad-x)] pb-3">
                <BlockGrid ids={ids} project={project} onOpenItem={onOpenItem} />
            </div>
        </section>
    );
}

/** The Display menu's switch for the band. Nothing when the settings list no block for it. */
export function GlanceSwitch() {
    const [settings, write] = useWorkSettings();

    if (settings.blocks.project.length === 0) {
        return null;
    }

    return (
        <label className="flex items-start gap-3 text-sm">
            <span className="flex-1">
                <span className="block font-medium">At a glance</span>
                <span className="block text-xs text-muted-foreground">
                    The project's lists above the items. The overview shows them for every project.
                </span>
            </span>
            <Switch
                aria-label="At a glance"
                checked={settings.blocks.projectOpen}
                onCheckedChange={(projectOpen) => write({ blocks: { ...settings.blocks, projectOpen } }, "global")}
            />
        </label>
    );
}
