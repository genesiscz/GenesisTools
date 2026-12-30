import { openXTab, type XTab } from "@app/browser-extension/lib/x-tabs/client";
import type { StatusPage } from "./status-page";

/** Gives `work` a background tab in the browser that runs our extension, and closes it afterwards. */
export async function withExtensionPage<T>(signal: AbortSignal, work: (page: StatusPage) => Promise<T>): Promise<T> {
    const held: { tab: XTab | null } = { tab: null };
    let listener: Parameters<StatusPage["onAnswer"]>[0] = () => {};

    try {
        return await work({
            onAnswer(next) {
                listener = next;
                return () => {
                    listener = () => {};
                };
            },
            open: async (postId) => {
                const tab = await openXTab(postId, signal);
                held.tab = tab;
                tab.onAnswer((answer) => listener(answer));
            },
            scroll: async () => {
                await held.tab?.scroll();
            },
            signedIn: async () => (await held.tab?.signedIn()) ?? false,
        });
    } finally {
        await held.tab?.close();
    }
}
