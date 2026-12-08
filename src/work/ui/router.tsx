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
            },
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
