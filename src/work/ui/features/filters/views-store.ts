/**
 * The saved views of the dashboard, on the server under "web.views" (M2-7, M3-30), so another browser, a private
 * window and the phone see the same list. This browser keeps a copy for when the server has no uiGet. The first read
 * that finds no server value copies the views of the old settings (`savedViews` in "web.settings") up once. A view
 * saved in another tab of this browser shows here at once, through the tab's one storage listener (`lib/other-tabs`).
 */
import {
    parseViewsDoc,
    viewsFromSettings,
    WEB_VIEWS_KEY,
    type WebView,
    type WebViewsDoc,
} from "@app/work/ui/features/filters/filters";
import { browserStorage } from "@app/work/ui/features/views/ui-doc";
import { callWorkLoose, isMissingMethod, unwrapWork } from "@app/work/ui/lib/api";
import { followOtherTabs } from "@app/work/ui/lib/other-tabs";
import { workSettingsStore } from "@app/work/ui/lib/settings";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import { useEffect, useSyncExternalStore } from "react";
import { z } from "zod/mini";

const LOCAL_KEY = "gt-work-web-views";

export type CallLoose = (method: string, params: Record<string, unknown>) => Promise<Reply<unknown>>;

export interface ViewsStorage {
    read(key: string): string | null;
    write(key: string, value: string): void;
}

export interface ViewsState {
    views: readonly WebView[];
    source: "local" | "server";
}

export interface ViewsStore {
    get(): ViewsState;
    subscribe(listener: () => void): () => void;
    start(): Promise<void>;
    /** Applies the change here at once and on the server; a write that lost a race is applied again on top. */
    update(change: (views: readonly WebView[]) => WebView[]): Promise<void>;
    /** Takes the views another tab saved: shown at once, never written back, and equal ones tell nobody. */
    adopt(text: string): void;
}

const uiGetReply = z.object({
    values: z.record(z.string(), z.nullable(z.object({ value: z.unknown(), rev: z.number() }))),
});
const uiSetReply = z.object({ rev: z.number() });

function readLocal(storage: ViewsStorage): WebView[] | undefined {
    try {
        const raw = storage.read(LOCAL_KEY);
        return raw === null || raw === "" ? undefined : parseViewsDoc(SafeJSON.parse(raw)).views;
    } catch (error) {
        console.debug("[work] unreadable local views", error);
        return undefined;
    }
}

export function createViewsStore(options: {
    call: CallLoose;
    storage: ViewsStorage;
    /** The views of the settings before "web.views"; read once, when neither the server nor this browser has any. */
    legacy: () => WebView[];
}): ViewsStore {
    let state: ViewsState = { views: readLocal(options.storage) ?? [], source: "local" };
    let rev: number | undefined;
    let started: Promise<void> | undefined;
    /** True once the first read answered; a change made before it is applied again on what the server held. */
    let ready = false;
    let writes: Promise<void> = Promise.resolve();
    const listeners = new Set<() => void>();

    const show = (views: readonly WebView[], source: ViewsState["source"]) => {
        state = { views, source };

        for (const listener of listeners) {
            listener();
        }
    };

    const set = (views: readonly WebView[], source: ViewsState["source"] = state.source) => {
        try {
            options.storage.write(LOCAL_KEY, SafeJSON.stringify({ v: 1, views: [...views] } satisfies WebViewsDoc));
        } catch (error) {
            console.debug("[work] local views not kept", error);
        }

        show(views, source);
    };

    const readServer = async (): Promise<{ views?: WebView[]; rev?: number } | undefined> => {
        let reply: Reply<unknown>;

        try {
            reply = await options.call("uiGet", { keys: [WEB_VIEWS_KEY] });
        } catch (error) {
            if (isMissingMethod(error)) {
                return undefined;
            }

            throw error;
        }

        const found = uiGetReply.parse(unwrapWork("uiGet", reply)).values[WEB_VIEWS_KEY];
        return found ? { views: parseViewsDoc(found.value).views, rev: found.rev } : {};
    };

    const send = async (views: readonly WebView[]) => {
        const value: WebViewsDoc = { v: 1, views: [...views] };
        // Revision 0 says the key was read as absent, so a second tab's first write is a conflict, not an overwrite.
        return options.call("uiSet", { key: WEB_VIEWS_KEY, value, ifRev: rev ?? 0 });
    };

    const write = async (change: (views: readonly WebView[]) => WebView[]) => {
        let reply = await send(state.views);
        const conflict = !reply.ok && reply.diagnostics.some((diagnostic) => diagnostic.code === "REV_CONFLICT");

        if (conflict) {
            const fresh = await readServer();
            rev = fresh?.rev;
            set(change(fresh?.views ?? [...state.views]));
            reply = await send(state.views);
        }

        rev = uiSetReply.parse(unwrapWork("uiSet", reply)).rev;
    };

    const store: ViewsStore = {
        get: () => state,
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        start() {
            started ??= readServer()
                .then(
                    async (server) => {
                        if (server === undefined) {
                            if (state.views.length === 0) {
                                set(options.legacy());
                            }

                            return;
                        }

                        rev = server.rev;

                        if (server.views !== undefined) {
                            set(server.views, "server");
                            return;
                        }

                        // Nothing on the server yet: this browser's views, or the old settings' views, go up once.
                        const first = state.views.length > 0 ? state.views : options.legacy();
                        set(first, "server");

                        if (first.length > 0) {
                            await write((views) => [...views]);
                        }
                    },
                    (error: unknown) => {
                        console.debug("[work] the saved views could not be read from the server", error);
                        // Read again with the next change: one failed start must not keep every edit in this browser.
                        started = undefined;
                    }
                )
                .finally(() => {
                    ready = true;
                });
            return started;
        },
        update(change) {
            const early = !ready;
            set(change(state.views));
            writes = writes
                .then(() => {
                    const unread = state.source !== "server";
                    return store.start().then(() => unread);
                })
                .then((unread) => {
                    // What the server held replaced the list just now, so this change goes on top of it again.
                    if (early || (unread && state.source === "server")) {
                        set(change(state.views));
                    }

                    return state.source === "server" ? write(change) : undefined;
                })
                .catch((error: unknown) => {
                    console.debug("[work] the views were kept in this browser only", error);
                });
            return writes;
        },
        adopt(text) {
            let views: WebView[];

            try {
                views = parseViewsDoc(SafeJSON.parse(text, { strict: true })).views;
            } catch (error) {
                console.debug("[work] the views of another tab could not be read", error);
                return;
            }

            if (SafeJSON.stringify(views) !== SafeJSON.stringify(state.views)) {
                show(views, state.source);
            }
        },
    };

    return store;
}

let shared: ViewsStore | undefined;

export function viewsStore(): ViewsStore {
    if (shared !== undefined) {
        return shared;
    }

    const store = createViewsStore({
        call: (method, params) => callWorkLoose(method, params),
        storage: browserStorage,
        legacy: () => viewsFromSettings(workSettingsStore().get().doc.global.savedViews),
    });
    shared = store;
    followOtherTabs(LOCAL_KEY, (text) => store.adopt(text));
    return store;
}

/** The saved views, and the change function. */
export function useWebViews(): ViewsState & { update: ViewsStore["update"] } {
    const store = viewsStore();
    const state = useSyncExternalStore(store.subscribe, store.get, store.get);

    useEffect(() => {
        void store.start();
    }, [store]);

    return { ...state, update: store.update };
}
