/**
 * The recent searches of the search page (round 4), kept like the recent places: in the server's UI state under
 * "web.searches" and in this browser, so another browser shows the same list.
 */
import {
    browserStorage,
    createUiDocStore,
    type UiDocStore,
    useUiDoc,
    workCall,
} from "@app/work/ui/features/views/ui-doc";
import {
    forgetSearch,
    parseSearches,
    recordSearch,
    type SearchesDoc,
    searchKey,
    WEB_SEARCHES_KEY,
} from "./blocks-model";

let searches: UiDocStore<SearchesDoc> | undefined;

export function searchesStore(): UiDocStore<SearchesDoc> {
    searches ??= createUiDocStore({
        key: WEB_SEARCHES_KEY,
        localKey: "gt-work-web-searches",
        parse: parseSearches,
        call: workCall,
        storage: browserStorage,
    });
    return searches;
}

/** Keeps one search; the same words as the newest one write nothing. */
export function rememberSearch(query: string): void {
    const store = searchesStore();
    const first = store.get().value.items[0];

    if (query.trim() === "" || (first !== undefined && searchKey(first.q) === searchKey(query))) {
        return;
    }

    void store.update((doc) => recordSearch(doc, query));
}

export function useRecentSearches() {
    const store = searchesStore();
    const state = useUiDoc(store);

    return {
        searches: state.value.items,
        forget: (query: string) => void store.update((doc) => forgetSearch(doc, query)),
        clear: () => void store.update((): SearchesDoc => ({ v: 1, items: [] })),
    };
}
