/** The last searches of the search page (web.searches), the newest first; one is removed with its cross (round 4). */
import { EventTime } from "@app/work/ui/components/EventTime";
import { Link } from "@tanstack/react-router";
import { History, X } from "lucide-react";
import { BlockFrame, type BlockProps, MORE_CLASS, PLACE_LINK_CLASS, PlaceRow, useBlockRows } from "./BlockFrame";
import { useRecentSearches } from "./searches";

export function RecentSearchesBlock({ limit }: BlockProps) {
    const rows = useBlockRows(limit);
    const { searches, forget, clear } = useRecentSearches();

    return (
        <BlockFrame
            id="recent-searches"
            entries={searches}
            rows={rows}
            entryKey={(entry) => entry.q}
            renderEntry={(entry) => (
                <PlaceRow
                    icon={<History className="size-3.5" />}
                    trailing={
                        <>
                            <EventTime
                                at={entry.ts}
                                label="Searched"
                                className="work-count w-16 flex-none text-end whitespace-nowrap"
                            />
                            <button
                                type="button"
                                className="flex-none rounded-sm p-0.5 text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                                aria-label={`Forget the search ${entry.q}`}
                                onClick={() => forget(entry.q)}
                            >
                                <X className="size-3" />
                            </button>
                        </>
                    }
                >
                    <Link to="/search" search={{ q: entry.q }} className={PLACE_LINK_CLASS}>
                        {entry.q}
                    </Link>
                </PlaceRow>
            )}
            actions={
                <button type="button" className={MORE_CLASS} onClick={clear}>
                    Clear
                </button>
            }
            empty="The words you search for show here."
            emptyAction={
                <Link to="/search" className={MORE_CLASS}>
                    Search
                </Link>
            }
        />
    );
}
