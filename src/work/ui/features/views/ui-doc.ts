/**
 * One value of the server's UI state (`uiGet` / `uiSet`), kept in this browser too: the pins under "web.favorites"
 * and the recent places under "web.recents". The server is the truth once it answered, so a pin outlives a storage
 * clear and shows in another browser; this browser's copy serves the first paint and a store without `uiGet`.
 * A write that lost a race (REV_CONFLICT) reads the server again and applies the same change on top. What another tab
 * of this browser saves reaches this one at once through the tab's one storage listener (`lib/other-tabs`), and is
 * neither written nor announced again.
 */
import { callWorkLoose, isMissingMethod, unwrapWork } from "@app/work/ui/lib/api";
import { followOtherTabs } from "@app/work/ui/lib/other-tabs";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import { useEffect, useSyncExternalStore } from "react";
import { z } from "zod/mini";

export type CallLoose = (method: string, params: Record<string, unknown>) => Promise<Reply<unknown>>;

export interface DocStorage {
    read(key: string): string | null;
    write(key: string, value: string): void;
}

export interface UiDocState<T> {
    value: T;
    source: "local" | "server";
}

export interface UiDocStore<T> {
    get(): UiDocState<T>;
    subscribe(listener: () => void): () => void;
    start(): Promise<void>;
    /** Applies the change here at once and on the server. */
    update(change: (value: T) => T): Promise<void>;
    /**
     * Takes the text another tab saved: this tab shows it at once, writes nothing and tells nobody when it equals what
     * it holds. Its next write finds the newer revision on the server and puts its change on top.
     */
    adopt(text: string): void;
}

export interface UiDocOptions<T> {
    /** The server key, "web.favorites". */
    key: string;
    /** This browser's copy. */
    localKey: string;
    /** Reads any stored shape; a value that does not parse gives the empty document. */
    parse: (raw: unknown) => T;
    call: CallLoose;
    storage: DocStorage;
}

const uiGetReply = z.object({
    values: z.record(z.string(), z.nullable(z.object({ value: z.unknown(), rev: z.number() }))),
});
const uiSetReply = z.object({ rev: z.number() });

function isConflict(reply: Reply<unknown>): boolean {
    return !reply.ok && reply.diagnostics.some((diagnostic) => diagnostic.code === "REV_CONFLICT");
}

export function createUiDocStore<T>(options: UiDocOptions<T>): UiDocStore<T> {
    const readLocal = (): T => {
        try {
            const raw = options.storage.read(options.localKey);
            return options.parse(raw === null || raw === "" ? undefined : SafeJSON.parse(raw));
        } catch (error) {
            console.debug(`[work] unreadable local ${options.key}`, error);
            return options.parse(undefined);
        }
    };

    let state: UiDocState<T> = { value: readLocal(), source: "local" };
    /** What the server holds (without one: this browser), before the changes still to be written. */
    let confirmed: T = state.value;
    let pending: ((value: T) => T)[] = [];
    let rev: number | undefined;
    /** True once the server answered what it holds, or that it has no UI state at all. */
    let loaded = false;
    let started: Promise<void> | undefined;
    let writes: Promise<void> = Promise.resolve();
    const listeners = new Set<() => void>();

    /** Shows the confirmed document with the changes still to be written on top, and keeps it in this browser. */
    const show = (source: UiDocState<T>["source"] = state.source, keep = true) => {
        const value = pending.reduce((doc, change) => change(doc), confirmed);
        state = { value, source };

        try {
            if (keep) {
                options.storage.write(options.localKey, SafeJSON.stringify(value));
            }
        } catch (error) {
            console.debug(`[work] local ${options.key} not kept`, error);
        }

        for (const listener of listeners) {
            listener();
        }
    };

    /** undefined: the store has no uiGet; null: the key holds nothing yet. */
    const readServer = async (): Promise<{ value: T; rev: number } | null | undefined> => {
        let reply: Reply<unknown>;

        try {
            reply = await options.call("uiGet", { keys: [options.key] });
        } catch (error) {
            if (isMissingMethod(error)) {
                return undefined;
            }

            throw error;
        }

        const found = uiGetReply.parse(unwrapWork("uiGet", reply)).values[options.key];
        return found ? { value: options.parse(found.value), rev: found.rev } : null;
    };

    // Revision 0 says the key was read as absent, so a second tab's first write is a conflict, not an overwrite.
    const send = (value: T) => options.call("uiSet", { key: options.key, value, ifRev: rev ?? 0 });

    /** One change on the server; on a lost race, the same change on top of what the server holds now. */
    const write = async (change: (value: T) => T) => {
        let next = change(confirmed);
        let reply = await send(next);

        if (isConflict(reply)) {
            const fresh = await readServer();
            rev = fresh?.rev;
            confirmed = fresh?.value ?? confirmed;
            next = change(confirmed);
            reply = await send(next);
        }

        rev = uiSetReply.parse(unwrapWork("uiSet", reply)).rev;
        confirmed = next;
    };

    const load = async () => {
        const server = await readServer();

        if (server === undefined) {
            loaded = true;
            return;
        }

        if (server !== null) {
            rev = server.rev;
            confirmed = server.value;
        } else {
            // Nothing on the server yet: this browser's copy goes up once, without the changes still to be written.
            await write((value) => value);
        }

        loaded = true;
        show("server");
    };

    /** Writes the waiting changes in their order. One that fails stays, with those after it, for the next try. */
    const flush = async () => {
        await store.start();

        while (loaded && pending.length > 0) {
            const change = pending[0];

            if (state.source === "server") {
                await write(change);
            } else {
                confirmed = change(confirmed);
            }

            pending = pending.slice(1);
            show();
        }
    };

    const store: UiDocStore<T> = {
        get: () => state,
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        start() {
            started ??= load().catch((error: unknown) => {
                console.debug(`[work] ${options.key} could not be read from the server`, error);
                // The next change tries again: a server that was down for a moment does not end the sync.
                started = undefined;
            });
            return started;
        },
        update(change) {
            pending = [...pending, change];
            show();
            writes = writes.then(flush).catch((error: unknown) => {
                console.debug(`[work] ${options.key} is kept in this browser until the server takes it`, error);
            });
            return writes;
        },
        adopt(text) {
            let value: T;

            try {
                value = options.parse(SafeJSON.parse(text, { strict: true }));
            } catch (error) {
                console.debug(`[work] ${options.key} from another tab could not be read`, error);
                return;
            }

            if (SafeJSON.stringify(value) !== SafeJSON.stringify(state.value)) {
                // The changes still to be written stay on top, and nothing is written back to this browser's copy.
                confirmed = value;
                show(state.source, false);
            }
        },
    };

    // The tab's stores are made once each (`labelsStore()`, `favoritesStore()`); the listener behind this is one per tab.
    followOtherTabs(options.localKey, (text) => store.adopt(text));
    return store;
}

export const browserStorage: DocStorage = {
    read: (key) => (typeof localStorage === "undefined" ? null : localStorage.getItem(key)),
    write: (key, value) => {
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(key, value);
        }
    },
};

export const workCall: CallLoose = (method, params) => callWorkLoose(method, params);

/** The value of a store, started on first use. */
export function useUiDoc<T>(store: UiDocStore<T>): UiDocState<T> {
    const state = useSyncExternalStore(store.subscribe, store.get, store.get);

    useEffect(() => {
        void store.start();
    }, [store]);

    return state;
}
