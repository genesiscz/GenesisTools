/**
 * The widget inbox switches the server reads ("work.notify"): a watched item changed, a comment named the owner. The
 * notifier of the store sends those lines; the dashboard's own bell keeps its switches in "web.settings".
 */
import {
    browserStorage,
    createUiDocStore,
    type UiDocStore,
    useUiDoc,
    workCall,
} from "@app/work/ui/features/views/ui-doc";
import { NOTICES_KEY, type NoticeSwitches, type NoticesDoc, parseNotices } from "@genesiscz/utils/work/notices";

let store: UiDocStore<NoticesDoc> | undefined;

export function noticesStore(): UiDocStore<NoticesDoc> {
    store ??= createUiDocStore({
        key: NOTICES_KEY,
        localKey: "gt-work-widget-notices",
        parse: parseNotices,
        call: workCall,
        storage: browserStorage,
    });
    return store;
}

export function useWidgetNotices(): [NoticeSwitches, (patch: Partial<NoticeSwitches>) => void] {
    const notices = noticesStore();
    const state = useUiDoc(notices);
    const set = (patch: Partial<NoticeSwitches>): void => {
        void notices.update((doc) => ({
            ...doc,
            surfaces: { ...doc.surfaces, widget: { ...doc.surfaces.widget, ...patch } },
        }));
    };
    return [state.value.surfaces.widget, set];
}
