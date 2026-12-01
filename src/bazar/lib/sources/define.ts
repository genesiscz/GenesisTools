import type { StepContext } from "@app/bazar/lib/pipeline/define";
import { sha256Hex } from "@app/bazar/lib/sources/shared";
import type { Source, SourceDefinition } from "@app/bazar/lib/sources/types";
import { SafeJSON } from "@genesiscz/utils/json";
import type { z } from "zod";

/** The author's types, kept on the source so the config and the profiles can derive theirs from the table. */
export interface SourceTypes<Query, Options, Route extends string> {
    readonly query: z.ZodType<Query>;
    readonly options: z.ZodType<Options>;
    readonly routes: readonly Route[];
}

export type DefinedSource<Id extends string, Query, Options, Route extends string> = Source<Id> & {
    readonly types: SourceTypes<Query, Options, Route>;
};

/** Route names are inferred from the routes table only; defaultRoute must then be one of them. */
export type AuthoredSource<Id extends string, Query, Options, Route extends string> = Omit<
    SourceDefinition<Id, Query, Options, Route>,
    "defaultRoute"
> & { readonly defaultRoute: NoInfer<Route> };

/** Object keys sorted at every depth, so two equal queries always give the same text. */
function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(sortKeys);
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value)
                .filter(([, entry]) => entry !== undefined)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([key, entry]) => [key, sortKeys(entry)])
        );
    }

    return value;
}

/** sha256 of the parsed, key-sorted value: equal queries share a key whatever their key order or defaults. */
export function stableKey(value: unknown): string {
    return sha256Hex(SafeJSON.stringify(sortKeys(value)));
}

/**
 * Turns what the author wrote (typed by its own query, options and route names) into what the engine sees (inputs
 * arrive as unknown and are parsed here). A missing options value means the source's default options.
 */
export function defineSource<const Id extends string, Query, Options, Route extends string>(
    def: AuthoredSource<Id, Query, Options, Route>
): DefinedSource<Id, Query, Options, Route> {
    const isRoute = (name: string): name is Route => Object.hasOwn(def.routes, name);
    const routeNames = Object.keys(def.routes).filter(isRoute);
    const parseOptions = (options: unknown): Options => def.options.parse(options ?? def.defaults.options);

    return {
        id: def.id,
        label: def.label,
        lifecycle: def.lifecycle,
        facts: def.facts,
        policy: def.policy,
        routeNames,
        routeKinds: Object.fromEntries(routeNames.map((name) => [name, def.routes[name].kinds])),
        defaultRoute: def.defaultRoute,
        defaults: def.defaults,
        types: { query: def.query, options: def.options, routes: routeNames },
        queryKey(query) {
            return stableKey(def.query.parse(query));
        },
        parseQuery(query) {
            return def.query.parse(query);
        },
        read(input, ctx: StepContext) {
            if (!isRoute(input.route)) {
                throw new Error(`${def.id}: unknown route "${input.route}" (routes: ${routeNames.join(", ")})`);
            }

            const chain = def.routes[input.route];
            return chain.run(
                { query: def.query.parse(input.query), options: parseOptions(input.options), depth: input.depth },
                ctx
            );
        },
        probe(input, ctx) {
            return def.probe({ ids: input.ids, controlId: input.controlId, options: parseOptions(input.options) }, ctx);
        },
        detail(input, ctx) {
            return def.detail({ id: input.id, url: input.url ?? null, options: parseOptions(input.options) }, ctx);
        },
    };
}

/** The table of sources. The key of each entry must equal the id of its source, or the call does not compile. */
export function defineSources<T extends { readonly [K in keyof T]: Source<K & string> }>(table: T): T {
    return table;
}
