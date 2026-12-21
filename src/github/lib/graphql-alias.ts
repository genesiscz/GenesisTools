/** The same mutation for several subjects in ONE request: each gets an alias, so each succeeds or fails alone. */

export interface AliasedOutcome {
    data?: unknown;
    error?: string;
}

export interface AliasedMutation {
    client: { graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> };
    name: string;
    /** GraphQL types of the variables that differ per subject, e.g. `{ threadId: "ID!" }`. */
    types: Record<string, string>;
    /** Variables every alias shares. */
    shared?: Record<string, { type: string; value: unknown }>;
    /** The mutation field with its selection; `v` gives the variable reference of a name. */
    field: (v: (name: string) => string) => string;
    subjects: Array<Record<string, unknown>>;
    /** Subjects per request. */
    size?: number;
}

export const ALIASES_PER_REQUEST = 20;

function message(value: unknown): string {
    return value instanceof Error ? value.message : String(value);
}

function partialAnswer(error: unknown): { data: Record<string, unknown>; errors: Map<string, string> } {
    const data: Record<string, unknown> = {};
    const errors = new Map<string, string>();

    if (typeof error !== "object" || error === null) {
        return { data, errors };
    }

    if ("data" in error && typeof error.data === "object" && error.data !== null) {
        Object.assign(data, error.data);
    }

    if ("errors" in error && Array.isArray(error.errors)) {
        for (const entry of error.errors) {
            if (typeof entry === "object" && entry !== null && "path" in entry && Array.isArray(entry.path)) {
                errors.set(String(entry.path[0]), "message" in entry ? String(entry.message) : message(error));
            }
        }
    }

    return { data, errors };
}

/** One outcome per subject, in order. A request that fails as a whole fails each of its subjects with its text. */
export async function aliasedMutation({
    client,
    name,
    types,
    shared = {},
    field,
    subjects,
    size = ALIASES_PER_REQUEST,
}: AliasedMutation): Promise<AliasedOutcome[]> {
    const outcomes: AliasedOutcome[] = [];

    for (let start = 0; start < subjects.length; start += size) {
        const chunk = subjects.slice(start, start + size);
        const declarations: string[] = Object.entries(shared).map(([key, { type }]) => `$${key}: ${type}`);
        const variables: Record<string, unknown> = Object.fromEntries(
            Object.entries(shared).map(([key, { value }]) => [key, value])
        );
        const fields = chunk.map((subject, i) => {
            for (const [key, type] of Object.entries(types)) {
                declarations.push(`$${key}${i}: ${type}`);
                variables[`${key}${i}`] = subject[key];
            }

            return `  a${i}: ${field((key) => (key in types ? `$${key}${i}` : `$${key}`))}`;
        });
        const query = `mutation ${name}(${declarations.join(", ")}) {\n${fields.join("\n")}\n}`;

        try {
            const data = await client.graphql<Record<string, unknown>>(query, variables);
            outcomes.push(...chunk.map((_, i) => ({ data: data[`a${i}`] })));
        } catch (error) {
            const partial = partialAnswer(error);
            outcomes.push(
                ...chunk.map((_, i) => {
                    const alias = `a${i}`;
                    return partial.data[alias]
                        ? { data: partial.data[alias] }
                        : { error: partial.errors.get(alias) ?? message(error) };
                })
            );
        }
    }

    return outcomes;
}
