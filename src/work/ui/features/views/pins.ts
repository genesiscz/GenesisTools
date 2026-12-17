/**
 * Pins and recent places (M2-18, M2-19): "web.favorites" holds what the owner pinned (items, projects, saved views),
 * "web.recents" the last items and projects opened, newest first, at most 50. Both live in the server's UI state,
 * so a pin survives a storage clear and `tools work ui-get web.favorites` lists it.
 */
import { WorkCallError } from "@app/work/ui/lib/api";
import { z } from "zod/mini";
import { browserStorage, createUiDocStore, type UiDocStore, useUiDoc, workCall } from "./ui-doc";

export const WEB_FAVORITES_KEY = "web.favorites";
export const WEB_RECENTS_KEY = "web.recents";
export const RECENTS_MAX = 50;

export const PIN_KINDS = ["item", "project", "view"] as const;
export type PinKind = (typeof PIN_KINDS)[number];
export type RecentKind = Exclude<PinKind, "view">;

export interface Pin {
    kind: PinKind;
    ref: string;
    ts: string;
}

export interface Recent {
    kind: RecentKind;
    ref: string;
    ts: string;
}

export interface FavoritesDoc {
    v: 1;
    items: Pin[];
}

export interface RecentsDoc {
    v: 1;
    items: Recent[];
}

const pinSchema = z.object({ kind: z.enum(PIN_KINDS), ref: z.string().check(z.minLength(1)), ts: z.string() });
const recentSchema = z.object({
    kind: z.enum(["item", "project"]),
    ref: z.string().check(z.minLength(1)),
    ts: z.string(),
});
const docSchema = z.object({ v: z.literal(1), items: z.array(z.unknown()) });

/** Every entry that parses; a stored value of another shape gives an empty list. */
function entries<T>(raw: unknown, schema: z.ZodMiniType<T>): T[] {
    const doc = docSchema.safeParse(raw);

    if (!doc.success) {
        return [];
    }

    return doc.data.items.flatMap((item) => {
        const parsed = schema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
    });
}

export function parseFavorites(raw: unknown): FavoritesDoc {
    return { v: 1, items: entries(raw, pinSchema) };
}

export function parseRecents(raw: unknown): RecentsDoc {
    return { v: 1, items: entries(raw, recentSchema).slice(0, RECENTS_MAX) };
}

export function isPinned(doc: FavoritesDoc, kind: PinKind, ref: string): boolean {
    return doc.items.some((pin) => pin.kind === kind && pin.ref === ref);
}

/** Pins it at the end, or takes the pin away. */
export function togglePin(doc: FavoritesDoc, kind: PinKind, ref: string, now: Date = new Date()): FavoritesDoc {
    if (isPinned(doc, kind, ref)) {
        return { v: 1, items: doc.items.filter((pin) => !(pin.kind === kind && pin.ref === ref)) };
    }

    return { v: 1, items: [...doc.items, { kind, ref, ts: now.toISOString() }] };
}

/** Puts the place first; an earlier visit of the same place moves up rather than repeating. */
export function recordRecent(doc: RecentsDoc, kind: RecentKind, ref: string, now: Date = new Date()): RecentsDoc {
    const rest = doc.items.filter((item) => !(item.kind === kind && item.ref === ref));
    return { v: 1, items: [{ kind, ref, ts: now.toISOString() }, ...rest].slice(0, RECENTS_MAX) };
}

/** A read the store refused because the thing is not there (a removed item, a mistyped ref); never a lost connection. */
export function isGone(error: unknown): boolean {
    return error instanceof WorkCallError && error.diagnostics.some((diagnostic) => diagnostic.code === "NOT_FOUND");
}

/** Takes places out of the recent list (W-09): a place that stopped existing leaves it. */
export function forgetRecents(doc: RecentsDoc, gone: readonly Pick<Recent, "kind" | "ref">[]): RecentsDoc {
    const out = new Set(gone.map((place) => `${place.kind}:${place.ref}`));
    return { v: 1, items: doc.items.filter((item) => !out.has(`${item.kind}:${item.ref}`)) };
}

let favorites: UiDocStore<FavoritesDoc> | undefined;
let recents: UiDocStore<RecentsDoc> | undefined;

export function favoritesStore(): UiDocStore<FavoritesDoc> {
    favorites ??= createUiDocStore({
        key: WEB_FAVORITES_KEY,
        localKey: "gt-work-web-favorites",
        parse: parseFavorites,
        call: workCall,
        storage: browserStorage,
    });
    return favorites;
}

export function recentsStore(): UiDocStore<RecentsDoc> {
    recents ??= createUiDocStore({
        key: WEB_RECENTS_KEY,
        localKey: "gt-work-web-recents",
        parse: parseRecents,
        call: workCall,
        storage: browserStorage,
    });
    return recents;
}

export function useFavorites() {
    const store = favoritesStore();
    const state = useUiDoc(store);

    return {
        pins: state.value.items,
        source: state.source,
        isPinned: (kind: PinKind, ref: string) => isPinned(state.value, kind, ref),
        toggle: (kind: PinKind, ref: string) => store.update((doc) => togglePin(doc, kind, ref)),
    };
}

export function useRecents() {
    const store = recentsStore();
    const state = useUiDoc(store);

    return {
        recents: state.value.items,
        record: (kind: RecentKind, ref: string) => {
            const first = store.get().value.items[0];

            // The same place again (a reload, a filter change) writes nothing.
            if (first?.kind === kind && first.ref === ref) {
                return;
            }

            void store.update((doc) => recordRecent(doc, kind, ref));
        },
        forget: (gone: readonly Pick<Recent, "kind" | "ref">[]) => {
            const held = store.get().value;

            // Nothing of it is held (another tab took it out first): no write, so a received change is not sent again.
            if (forgetRecents(held, gone).items.length === held.items.length) {
                return;
            }

            void store.update((doc) => forgetRecents(doc, gone));
        },
    };
}
