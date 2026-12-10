/** Small readers of the store's replies, which reach the browser as plain JSON. */
export function recordOf(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

export function textOf(value: unknown): string | undefined {
    return typeof value === "string" && value !== "" ? value : undefined;
}

export interface BatchCall {
    method: string;
    params: Record<string, unknown>;
}

/** One row of a `list` reply, read from its plain JSON: the ref, title, state, type and project. */
export interface ListedRow {
    ref: string;
    title: string;
    state: string;
    type: string;
    project: string;
}

export function listedRows(data: unknown): ListedRow[] {
    if (!Array.isArray(data)) {
        return [];
    }

    return data.flatMap((entry): ListedRow[] => {
        const row = recordOf(entry);
        const ref = textOf(row.ref);
        const title = textOf(row.title);
        return ref === undefined || title === undefined
            ? []
            : [
                  {
                      ref,
                      title,
                      state: textOf(row.state) ?? "",
                      type: textOf(row.type) ?? "",
                      project: textOf(row.project) ?? "",
                  },
              ];
    });
}

/** Drops the undefined values, so the store keeps its defaults. */
export function defined(params: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
}

/** The ids of the items the add and spot calls of a batch made, in call order. */
export function madeIds(data: unknown, calls: readonly BatchCall[]): string[] {
    if (!Array.isArray(data)) {
        return [];
    }

    return data.flatMap((reply: unknown, index): string[] => {
        const method = calls[index]?.method;

        if (method !== "add" && method !== "spot") {
            return [];
        }

        const items = recordOf(recordOf(reply).data).items;
        const id = Array.isArray(items) ? recordOf(items[0]).id : undefined;
        return typeof id === "string" ? [id] : [];
    });
}

/** The recommended and required fields of a type from the project's rules (`config`), "off" left out. */
export interface FieldRule {
    field: string;
    level: string;
    measure?: string;
}

export function rulesOf(data: unknown): FieldRule[] {
    const rows = recordOf(data).rows;
    const fields = Array.isArray(rows) ? recordOf(rows[0]).fields : undefined;

    if (!Array.isArray(fields)) {
        return [];
    }

    return fields.flatMap((entry): FieldRule[] => {
        const row = recordOf(entry);
        const value = recordOf(recordOf(row.resolved).value);
        const level = typeof value.level === "string" ? value.level : undefined;

        if (typeof row.field !== "string" || level === undefined || level === "off") {
            return [];
        }

        return [{ field: row.field, level, measure: typeof value.measure === "string" ? value.measure : undefined }];
    });
}
