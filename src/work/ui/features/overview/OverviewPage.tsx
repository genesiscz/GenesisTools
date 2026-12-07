import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FolderKanban } from "lucide-react";

/** The shell's project list. Package P14 builds the overview (work item w_y73fi6v6). */
export function OverviewPage() {
    const projects = useQuery(workQuery("projects", {}));

    if (projects.isPending) {
        return <LoadingRows />;
    }

    if (projects.isError) {
        return <ErrorNote error={projects.error} />;
    }

    if (projects.data.length === 0) {
        return <p className="work-note">The store holds no item yet.</p>;
    }

    return (
        <div className="work-rows">
            {projects.data.map((project) => (
                <Link key={project} to="/p/$project" params={{ project }} className="work-row">
                    <FolderKanban className="size-3.5 text-muted-foreground" />
                    <span className="work-row-title">{project}</span>
                </Link>
            ))}
        </div>
    );
}
