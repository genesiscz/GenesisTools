/**
 * The fields of the add-filter menu: their options with the counts of the project (or of the parent in the URL), and
 * the patch each pick sends. The menu answers with an option's label, so each field keeps its options to map back.
 */
import {
    DUE_PRESETS,
    dueRange,
    type FacetOption,
    foundItems,
    titleOptions,
    toggleIn,
    vocabOptions,
    workerLabel,
} from "@app/work/ui/features/filters/filters";
import { useFacets, useItem, useOutline, workQuery } from "@app/work/ui/lib/hooks";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { severityFace, stateFace, toneClass, typeFace, type VocabFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_STATES, ITEM_TYPES, OPEN_STATES, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { useQuery } from "@tanstack/react-query";
import type { FilterField } from "@ui/arc/filter-toolbar/filter-toolbar";

export interface FilterFieldSpec {
    field: FilterField;
    options: FacetOption[];
    apply: (value: string) => Partial<WorkSearch>;
}

const TAG_LIMIT = 40;
const WORKER_LIMIT = 20;

function faceIcon(face: VocabFace | undefined) {
    if (face === undefined) {
        return undefined;
    }

    const Icon = face.icon;
    return <Icon className={cn("size-3.5", toneClass(face.tone))} />;
}

type FaceOf = (value: string) => VocabFace | undefined;

function menuField(id: string, label: string, options: FacetOption[], icons?: FaceOf): FilterField {
    return {
        id,
        label,
        options: options.map((option) => ({
            value: option.value,
            label: option.label,
            hint: option.count,
            icon: icons === undefined ? undefined : faceIcon(icons(option.value)),
        })),
    };
}

function spec(
    field: { id: string; label: string; icons?: FaceOf },
    options: FacetOption[],
    apply: (value: string) => Partial<WorkSearch>
): FilterFieldSpec {
    return { field: menuField(field.id, field.label, options, field.icons), options, apply };
}

export function useFilterFields(project: string, search: WorkSearch): { specs: FilterFieldSpec[]; underName?: string } {
    const facets = useFacets(project, search.under);
    const outline = useOutline(project, search);
    const under = useItem(search.under);
    const epics = useQuery(
        workQuery("list", { project, type: ["epic"], state: [...OPEN_STATES], fields: ["ref", "title"], limit: 500 })
    );
    const counts = facets.data;

    const states = vocabOptions(ITEM_STATES, counts?.states, (value) => stateFace(value).label, search.state);
    const types = vocabOptions(ITEM_TYPES, counts?.types, (value) => typeFace(value).label, search.type);
    const severities = vocabOptions(
        SEVERITIES,
        counts?.severities,
        (value) => severityFace(value)?.label ?? value,
        search.severity
    );
    const tags: FacetOption[] = (counts?.tags ?? [])
        .slice(0, TAG_LIMIT)
        .map((entry) => ({ value: entry.tag, label: entry.tag, count: entry.count }));
    const workers: FacetOption[] = [
        { value: "me", label: workerLabel("me") },
        ...(counts?.workers ?? [])
            .filter((entry) => entry.worker !== "me")
            .slice(0, WORKER_LIMIT)
            .map((entry) => ({ value: entry.worker, label: workerLabel(entry.worker), count: entry.count })),
    ];
    const forWhom = [
        ...new Set((outline.data?.nodes ?? []).flatMap((node) => (node.for === undefined ? [] : [node.for]))),
    ]
        .sort()
        .map((value) => ({ value, label: value }));
    const parents = titleOptions(foundItems(epics.data ?? []));

    const specs: FilterFieldSpec[] = [
        spec({ id: "state", label: "State", icons: stateFace }, states, (value) => {
            const state = ITEM_STATES.find((entry) => entry === value);
            return state === undefined ? {} : { state: toggleIn(search.state, state) };
        }),
        spec({ id: "type", label: "Type", icons: typeFace }, types, (value) => {
            const type = ITEM_TYPES.find((entry) => entry === value);
            return type === undefined ? {} : { type: toggleIn(search.type, type) };
        }),
        spec({ id: "severity", label: "Severity", icons: severityFace }, severities, (value) => {
            const severity = SEVERITIES.find((entry) => entry === value);
            return severity === undefined ? {} : { severity: toggleIn(search.severity, severity) };
        }),
        spec({ id: "tag", label: "Tag" }, tags, (value) => ({ tag: value })),
        spec({ id: "worker", label: "Worker" }, workers, (value) => ({ worker: value })),
        spec({ id: "under", label: "Parent" }, parents, (value) => ({ under: value })),
        spec(
            { id: "due", label: "Due" },
            [...DUE_PRESETS].map((preset) => ({ value: preset.id, label: preset.label })),
            (value) => {
                const preset = DUE_PRESETS.find((entry) => entry.id === value);
                return preset === undefined ? {} : dueRange(preset.id, new Date());
            }
        ),
        spec(
            { id: "closed", label: "Closed items" },
            [
                { value: "shown", label: "Shown" },
                { value: "hidden", label: "Hidden" },
            ],
            (value) => ({ closed: value === "shown" ? true : undefined })
        ),
    ];

    if (forWhom.length > 0 || search.for !== undefined) {
        specs.splice(
            5,
            0,
            spec({ id: "for", label: "For" }, forWhom, (value) => ({ for: value }))
        );
    }

    return { specs, underName: under.data?.item.title };
}
