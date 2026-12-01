import { bazos } from "@app/bazar/lib/sources/bazos";
import { datart } from "@app/bazar/lib/sources/datart";
import { defineSources } from "@app/bazar/lib/sources/define";
import { sbazar } from "@app/bazar/lib/sources/sbazar";
import type { z } from "zod";

/** Every source. A new source is one folder plus one entry here; the key must equal the source id. */
export const SOURCES = defineSources({ bazos, sbazar, datart });

export type SourceId = keyof typeof SOURCES;
export type QueryOf<K extends SourceId> = z.output<(typeof SOURCES)[K]["types"]["query"]>;
export type OptionsOf<K extends SourceId> = z.output<(typeof SOURCES)[K]["types"]["options"]>;
export type RouteOf<K extends SourceId> = (typeof SOURCES)[K]["types"]["routes"][number];

export function isSourceId(value: string): value is SourceId {
    return Object.hasOwn(SOURCES, value);
}
