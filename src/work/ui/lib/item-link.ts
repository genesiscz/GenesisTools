import { useWorkSettings } from "@app/work/ui/lib/settings";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

/**
 * An address with `?item=` opens the item's own page when the detail opens as a page, so a shared link follows the
 * setting. It waits for the server's settings, so a person who chose the side panel keeps it in a new browser too.
 */
export function useItemLinkOpensPage(item: string | undefined, project?: string): void {
    const { settings, source } = useWorkSettings(project);
    const navigate = useNavigate();
    const toPage = item !== undefined && source === "server" && settings.detailPlacement === "page";

    useEffect(() => {
        if (toPage && item !== undefined) {
            void navigate({ to: "/item/$ref", params: { ref: item }, replace: true });
        }
    }, [toPage, item, navigate]);
}
