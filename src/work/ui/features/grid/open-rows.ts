/**
 * The open rows of the tree, per project. The rows a person opened or closed stay in localStorage under one key per
 * project. A filtered view keeps its own set only while that filter is on: its path rows open by default, and a row
 * closed in the plain tree must not hide the match the filter is about.
 */
import type { OpenOverrides } from "@app/work/ui/features/grid/rows";
import { SafeJSON } from "@genesiscz/utils/json";
import { useCallback, useEffect, useState } from "react";

const STORAGE_PREFIX = "gt-work-grid-open:";

function isOverrides(value: unknown): value is Record<string, boolean> {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.values(value).every((open) => typeof open === "boolean")
    );
}

function readStored(project: string): OpenOverrides {
    try {
        const raw = window.localStorage.getItem(STORAGE_PREFIX + project);
        const parsed: unknown = raw === null ? {} : SafeJSON.parse(raw, { strict: true });
        return isOverrides(parsed) ? parsed : {};
    } catch (error) {
        console.debug("work grid: the stored open rows did not parse, so the tree opens at its default depth", error);
        return {};
    }
}

function writeStored(project: string, rows: OpenOverrides): void {
    try {
        window.localStorage.setItem(STORAGE_PREFIX + project, SafeJSON.stringify(rows));
    } catch (error) {
        console.debug("work grid: the open rows were not stored (storage full or blocked)", error);
    }
}

/** The open overrides of the project's tree, and the setter. `filter` is the key of an active filter, if any. */
export function useOpenRows(
    project: string,
    filter: string | undefined
): [OpenOverrides, (next: OpenOverrides) => void] {
    const [saved, setSaved] = useState<{ project: string; rows: OpenOverrides }>();
    const [scratch, setScratch] = useState<{ filter: string; rows: OpenOverrides }>();

    // Read after the first paint: the server render has no storage, and the first client render must match it.
    useEffect(() => {
        setSaved({ project, rows: readStored(project) });
    }, [project]);

    const rows =
        filter === undefined
            ? saved?.project === project
                ? saved.rows
                : {}
            : scratch?.filter === filter
              ? scratch.rows
              : {};

    const setRows = useCallback(
        (next: OpenOverrides) => {
            if (filter !== undefined) {
                setScratch({ filter, rows: next });
                return;
            }

            setSaved({ project, rows: next });
            writeStored(project, next);
        },
        [project, filter]
    );

    return [rows, setRows];
}
