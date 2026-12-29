/**
 * The server documents the Settings page owns, one entry each: how to read the one this tab holds and how to write
 * one from a settings file through its own store, so the open page shows it at once. Export and Import walk this
 * table; a new document the page owns is one more entry here.
 */
import { labelsStore } from "@app/work/ui/components/LabelChip";
import { noticesStore } from "@app/work/ui/features/comments/widget-notices";
import { parseViewsDoc, WEB_VIEWS_KEY } from "@app/work/ui/features/filters/filters";
import { viewsStore } from "@app/work/ui/features/filters/views-store";
import { parseTemplates, WORK_TEMPLATES_KEY } from "@app/work/ui/features/power/templates";
import { templatesBack } from "@app/work/ui/features/power/use-templates";
import { countWords } from "@app/work/ui/features/settings/settings-file";
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { workQuery, writeWorkLoose } from "@app/work/ui/lib/hooks";
import { LABEL_KINDS, parseLabelsDoc, WEB_LABELS_KEY } from "@app/work/ui/lib/labels";
import {
    type MineSettingsDoc,
    parseMineDoc,
    parseSettingsDoc,
    WEB_SETTINGS_KEY,
    type WebSettingsDoc,
    type WorkSettingsStore,
    workSettingsStore,
    writeLayerOf,
} from "@app/work/ui/lib/settings";
import { putBack, sameValue } from "@app/work/ui/lib/undo";
import { NOTICES_KEY, parseNotices } from "@genesiscz/utils/work/notices";
import type { QueryClient } from "@tanstack/react-query";

export interface SettingsDocument {
    /** The store key, as the file names it. */
    key: string;
    /** What a person calls it when the file has none of it: "the label looks". */
    words: string;
    /** What a person calls one value of it: "the looks of 4 labels". */
    describe(value: unknown): string;
    read(client: QueryClient): Promise<unknown>;
    /** What an undo of an import writes back, where that is not what an export reads. */
    held?(client: QueryClient): Promise<unknown>;
    write(value: unknown, client: QueryClient): Promise<void>;
    /**
     * Takes a write back: `before` and `written` are what `held` (or `read`) gave around it. A value that changed
     * since the write stays; resolves the names of those.
     */
    revert(change: SettingsChangeMade, client: QueryClient): Promise<string[]>;
}

export interface SettingsChangeMade {
    before: unknown;
    written: unknown;
}

/** Keys of `held` set to undefined, which removes them. */
function gone(held: object): Record<string, undefined> {
    return Object.fromEntries(Object.keys(held).map((key) => [key, undefined]));
}

/**
 * Writes a whole settings document into the layer a change lands in: the global settings, then each project's
 * overrides, exactly as the document has them. What that layer holds and the document does not is removed, as an undo
 * of an import needs. Throws when the server did not take a part of it.
 */
export async function writeSettingsDoc(
    doc: WebSettingsDoc | MineSettingsDoc,
    store: WorkSettingsStore = workSettingsStore(),
    { changedOnly = false }: { changedOnly?: boolean } = {}
): Promise<void> {
    const held = writeLayerOf(store.get());
    const heldProjects = held.projects;
    /** The patch that turns `from` into `to`; with `changedOnly` a key that already holds its value is left out. */
    const patchOf = (from: object, to: object) => {
        const patch = { ...gone(from), ...to };

        for (const key of Object.keys(patch)) {
            if (changedOnly && sameValue(Reflect.get(from, key), Reflect.get(to, key))) {
                Reflect.deleteProperty(patch, key);
            }
        }

        return patch;
    };
    let saved = await store.update(patchOf(held.global, doc.global), { scope: "global" });

    for (const project of new Set([...Object.keys(heldProjects), ...Object.keys(doc.projects)])) {
        const patch = patchOf(heldProjects[project] ?? {}, doc.projects[project] ?? {});

        if (!changedOnly || Object.keys(patch).length > 0) {
            saved = (await store.update(patch, { scope: "project", project })) && saved;
        }
    }

    if (!saved) {
        throw new Error("The server did not take the settings; this browser keeps them.");
    }
}

/** Takes a change of the settings back, key by key: the settings have no revision of their own to compare. */
export async function revertSettings(
    { before, written }: SettingsChangeMade,
    store: WorkSettingsStore = workSettingsStore()
): Promise<string[]> {
    const { value, kept } = putBack({ before, written, current: writeLayerOf(store.get()) });
    const doc = store.get().mine === null ? parseSettingsDoc(value) : parseMineDoc(value);
    await writeSettingsDoc(doc, store, { changedOnly: true });
    return kept;
}

/** The same for a document of a UI store, whose change runs again on top of what another writer put there. */
async function revertDoc<T>(
    update: (change: (now: T) => T) => Promise<void>,
    parse: (value: unknown) => T,
    { before, written }: SettingsChangeMade
): Promise<string[]> {
    let kept: string[] = [];
    await update((now) => {
        const back = putBack({ before: parse(before), written: parse(written), current: now });
        kept = back.kept;
        return parse(back.value);
    });
    return kept;
}

export const SETTINGS_DOCUMENTS: readonly SettingsDocument[] = [
    {
        key: WEB_SETTINGS_KEY,
        words: "the settings",
        describe: () => "the settings",
        read: async () => workSettingsStore().get().doc,
        held: async () => writeLayerOf(workSettingsStore().get()),
        // A person's layer holds overrides only, so its file is read without the defaults filled in.
        write: (value) =>
            writeSettingsDoc(workSettingsStore().get().mine === null ? parseSettingsDoc(value) : parseMineDoc(value)),
        revert: (change) => revertSettings(change),
    },
    {
        key: WEB_LABELS_KEY,
        words: "the label looks",
        describe: (value) => {
            const doc = parseLabelsDoc(value);
            const count = LABEL_KINDS.reduce((sum, kind) => sum + Object.keys(doc.kinds[kind]).length, 0);
            return `the looks of ${countWords(count, "label", "labels")}`;
        },
        read: async () => {
            await labelsStore().start();
            return labelsStore().get().value;
        },
        write: (value) => labelsStore().update(() => parseLabelsDoc(value)),
        revert: (change) => revertDoc(labelsStore().update, parseLabelsDoc, change),
    },
    {
        key: WEB_VIEWS_KEY,
        words: "the saved views",
        describe: (value) => countWords(parseViewsDoc(value).views.length, "saved view", "saved views"),
        read: async () => {
            await viewsStore().start();
            return { v: 1, views: [...viewsStore().get().views] };
        },
        write: (value) => viewsStore().update(() => parseViewsDoc(value).views),
        revert: (change) =>
            revertDoc(
                (next) => viewsStore().update((views) => next({ v: 1, views: [...views] }).views),
                parseViewsDoc,
                change
            ),
    },
    {
        key: WORK_TEMPLATES_KEY,
        words: "the templates",
        describe: (value) => countWords(parseTemplates(value).length, "template", "templates"),
        read: async (client) => {
            const read = await client.fetchQuery(workQuery("uiGet", { keys: [WORK_TEMPLATES_KEY] }));
            return read.values[WORK_TEMPLATES_KEY]?.value ?? { v: 1, templates: [] };
        },
        write: (value, client) =>
            writeWorkLoose(client, "uiSet", {
                key: WORK_TEMPLATES_KEY,
                value: { v: 1, templates: parseTemplates(value) },
            }),
        revert: async ({ before, written }, client) => {
            const reply = unwrapWork("uiGet", await callWork("uiGet", { keys: [WORK_TEMPLATES_KEY] }));
            const fresh = reply.values[WORK_TEMPLATES_KEY] ?? null;
            const { next, kept } = templatesBack({
                current: parseTemplates(fresh?.value),
                written: parseTemplates(written),
                before: parseTemplates(before),
            });
            await writeWorkLoose(client, "uiSet", {
                key: WORK_TEMPLATES_KEY,
                value: { v: 1, templates: next },
                ifRev: fresh?.rev ?? 0,
            });
            return kept;
        },
    },
    {
        key: NOTICES_KEY,
        words: "the widget inbox switches",
        describe: () => "the widget inbox switches",
        read: async () => {
            await noticesStore().start();
            return noticesStore().get().value;
        },
        write: (value) => noticesStore().update(() => parseNotices(value)),
        revert: (change) => revertDoc(noticesStore().update, parseNotices, change),
    },
];
