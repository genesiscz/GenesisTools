import { useWorkSettings, type WebSettings, workSettingsStore } from "@app/work/ui/lib/settings";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

/**
 * Whether an address with `?item=` leaves the list for the item's page. `settled` says the settings read ended: with the
 * server's answer, or for good with this browser's own values (no `uiGet`, or the read failed).
 */
export function itemLinkOpensPage(input: {
    item: string | undefined;
    placement: WebSettings["detailPlacement"];
    settled: boolean;
}): boolean {
    return input.item !== undefined && input.settled && input.placement === "page";
}

/**
 * An address with `?item=` opens the item's own page when the detail opens as a page, so a shared link follows the
 * setting. It waits for the settings read to end, so a person who chose the side panel keeps it in a new browser too,
 * and a server with no settings still shows the item.
 */
export function useItemLinkOpensPage(item: string | undefined, project?: string): void {
    const { settings, source } = useWorkSettings(project);
    const navigate = useNavigate();
    const [read, setRead] = useState(false);
    const toPage = itemLinkOpensPage({
        item,
        placement: settings.detailPlacement,
        settled: read || source === "server",
    });

    useEffect(() => {
        if (item === undefined) {
            return;
        }

        let live = true;
        // It resolves for a failed read too, and the client's own timeout ends a server that never answers.
        void workSettingsStore()
            .start()
            .then(() => {
                if (live) {
                    setRead(true);
                }
            });
        return () => {
            live = false;
        };
    }, [item]);

    useEffect(() => {
        if (toPage && item !== undefined) {
            void navigate({ to: "/item/$ref", params: { ref: item }, replace: true });
        }
    }, [toPage, item, navigate]);
}
