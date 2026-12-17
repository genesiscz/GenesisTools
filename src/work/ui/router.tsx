import { PageError } from "@app/work/ui/components/Failure";
import { parseWorkUrl, stringifyWorkUrl } from "@app/work/ui/features/filters/url";
import { workQueryClient } from "@app/work/ui/lib/hooks";
import { routeTree } from "@app/work/ui/routeTree.gen";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";

export function getRouter() {
    const queryClient = workQueryClient();

    const router = createRouter({
        routeTree,
        defaultPreload: "intent",
        // A page that fails (its code or its data out of reach) says so in the page area, under the shell (Y-03). The
        // pages are not split into chunks (`codeSplitGroupings: []` in each route file): a chunk fetched on the first
        // click failed while the server was away, and the router then reloaded the tab into the browser's error page.
        defaultErrorComponent: PageError,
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
