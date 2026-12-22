import { send } from "@ext/api.bridge";
import { useConfig } from "@ext/api.hooks";
import type { PlacementKind } from "@ext/placement";
import { usePageNotice } from "@ext/placement-store";
import { DEFAULT_API_BASE_URL } from "@ext/shared/storage";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles, X } from "lucide-react";
import { type ReactNode, useEffect } from "react";

const START_COMMAND = "tools youtube server";

export function useServerHealth() {
    return useQuery({ queryKey: ["health"], queryFn: () => send<unknown>({ type: "api:health" }), retry: false });
}

export function ServerNotice({ health }: { health: ReturnType<typeof useServerHealth> }) {
    const queryClient = useQueryClient();
    const config = useConfig();

    if (!health.isError) {
        return null;
    }

    return (
        <div role="alert" className="yt-notice mb-2 space-y-2 text-sm">
            <p>Cannot reach the server at {config.data?.apiBaseUrl ?? DEFAULT_API_BASE_URL}.</p>
            <p className="text-muted-foreground">
                Start it in a terminal with{" "}
                <code className="select-all font-mono text-foreground">{START_COMMAND}</code>
            </p>
            <button
                type="button"
                className="yt-target rounded-md border border-border px-3"
                disabled={health.isFetching}
                onClick={() => void queryClient.invalidateQueries()}
            >
                {health.isFetching ? "Checking…" : "Retry"}
            </button>
        </div>
    );
}

/** What YouTube itself withholds on this page (members only, age check). */
export function PageNotice() {
    const notice = usePageNotice();
    return notice ? <p className="yt-notice mb-2 text-sm">{notice}</p> : null;
}

/**
 * The same tree in every placement, so moving the panel never remounts it. Docked, it is a small tab on the
 * right edge that opens a drawer; it opens only on a click and closes with Escape, its button or the tab.
 */
export function PanelShell({
    placement,
    label,
    open,
    onOpenChange,
    children,
}: {
    placement: PlacementKind;
    label: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children: ReactNode;
}) {
    const docked = placement === "docked";

    useEffect(() => {
        if (!docked || !open) {
            return;
        }

        // Bubble phase on window: a popup inside the panel takes its own Escape first and marks it handled.
        function onKeyDown(event: KeyboardEvent): void {
            if (event.key === "Escape" && !event.defaultPrevented) {
                onOpenChange(false);
            }
        }

        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [docked, open, onOpenChange]);

    return (
        <>
            {docked ? (
                <button
                    type="button"
                    className="yt-dock-tab"
                    aria-expanded={open}
                    aria-label={`GenesisTools: ${label}. ${open ? "Close" : "Open"} the panel`}
                    title={open ? "Close GenesisTools" : "Open GenesisTools"}
                    onClick={() => onOpenChange(!open)}
                >
                    <Sparkles className="size-3.5 text-primary" aria-hidden />
                    <span>{label}</span>
                </button>
            ) : null}
            <div className={docked ? "yt-dock-drawer" : "contents"} hidden={docked && !open}>
                {docked ? (
                    <button
                        type="button"
                        className="yt-dock-close"
                        aria-label="Close the panel"
                        title="Close"
                        onClick={() => onOpenChange(false)}
                    >
                        <X className="size-4" aria-hidden />
                    </button>
                ) : null}
                {children}
            </div>
        </>
    );
}
