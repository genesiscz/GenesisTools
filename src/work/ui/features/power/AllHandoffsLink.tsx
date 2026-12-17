/**
 * The way to every open handoff (principle 18): the sidebar lists the newest few, and this link under them opens the
 * list of all of them, with the count, filtered as the sidebar's own read.
 */
import { Link } from "@tanstack/react-router";

const SEARCH = { view: "list", type: ["handoff"], state: ["open", "active", "reopened"] } as const;

export function AllHandoffsLink({ project, total }: { project: string | undefined; total: number }) {
    const words = `All ${total} open handoffs`;
    const className = "work-link ms-2 px-2 py-1 text-xs";

    return project === undefined ? (
        <Link to="/all" search={{ ...SEARCH, type: [...SEARCH.type], state: [...SEARCH.state] }} className={className}>
            {words}
        </Link>
    ) : (
        <Link
            to="/p/$project"
            params={{ project }}
            search={{ ...SEARCH, type: [...SEARCH.type], state: [...SEARCH.state] }}
            className={className}
        >
            {words}
        </Link>
    );
}
