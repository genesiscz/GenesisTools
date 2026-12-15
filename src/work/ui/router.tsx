import { parseWorkUrl, stringifyWorkUrl } from "@app/work/ui/features/filters/url";
import { routeTree } from "@app/work/ui/routeTree.gen";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";

export function getRouter() {
    const queryClient = new QueryClient({
        defaultOptions: {
            queries: {
                // The events stream marks a query stale when its items change, so a read can stay fresh for a while.
                staleTime: 30_000,
                retry: 1,
                refetchOnWindowFocus: false,
                // A hidden tab reads nothing when the network comes back: the events stream says what it missed, and
                // the tab reads that once when it shows again (lib/live.ts). A visible one reads its stale queries.
                refetchOnReconnect: () => typeof document === "undefined" || document.visibilityState !== "hidden",
            },
            // A write while the network is gone fails at once with its error under the field, instead of waiting
            // paused and being sent later without a word (W3-11).
            mutations: { networkMode: "always" },
        },
    });

    const router = createRouter({
        routeTree,
        defaultPreload: "intent",
        // Plain repeated params (W2-36): "?severity=critical&severity=high", not JSON.
        parseSearch: parseWorkUrl,
        stringifySearch: stringifyWorkUrl,
        Wrap: (props: { children: React.ReactNode }) => {
            return <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>;
        },
    });

    return router;
}

declare module "@tanstack/react-router" {
    interface Register {
        router: ReturnType<typeof getRouter>;
    }
}
