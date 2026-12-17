/**
 * A project page's band of blocks above its list (round 4, principle 27): what is late, what changed since the last
 * look, the owner's active items and what changed lately, scoped to the project. It folds to one line, and the fold is
 * a setting, so the list keeps its room until it is opened.
 */
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { useId } from "react";
import { BlockGrid } from "./BlockGrid";
import { BLOCK_LABEL } from "./ids";

export function ProjectGlance({ project, onOpenItem }: { project: string; onOpenItem: (ref: string) => void }) {
    const [settings, write] = useWorkSettings();
    const panelId = useId();
    const ids = settings.blocks.project;
    const open = settings.blocks.projectOpen;

    if (ids.length === 0) {
        return null;
    }

    return (
        <section
            className="flex-none border-b border-[var(--work-hairline)]"
            aria-label="At a glance"
            data-project-glance
        >
            <div className="flex items-center gap-2 pe-[var(--work-pad-x)]">
                <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={panelId}
                    className="flex min-w-0 flex-1 items-center gap-2 ps-[var(--work-pad-x)] py-1.5 text-start text-[0.8125rem] hover:bg-[var(--work-wash)]"
                    onClick={() => write({ blocks: { ...settings.blocks, projectOpen: !open } }, "global")}
                    data-glance-toggle
                >
                    <ChevronRight
                        aria-hidden="true"
                        className={cn(
                            "size-3.5 flex-none transition-transform motion-reduce:transition-none",
                            open && "rotate-90"
                        )}
                    />
                    <span className="flex-none font-medium">At a glance</span>
                    <span
                        className="min-w-0 truncate text-[0.75rem] text-muted-foreground"
                        title={ids.map((id) => BLOCK_LABEL[id]).join(", ")}
                    >
                        {ids.map((id) => BLOCK_LABEL[id]).join(" · ")}
                    </span>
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
            {open && (
                <div id={panelId} className="max-h-[45svh] overflow-y-auto px-[var(--work-pad-x)] pb-3">
                    <BlockGrid ids={ids} project={project} onOpenItem={onOpenItem} />
                </div>
            )}
        </section>
    );
}
