import type { StartedBy } from "@genesiscz/utils/ai/consent/types";
import type { Actor } from "./model/item";

const PAGES: Readonly<Record<string, string>> = { web: "the work web", hub: "the hub", widget: "the widget" };

/** The page where the owner started this call, for the question about an AI account; undefined when it came from no page. */
export function pageOf({ kind, harness }: Actor): StartedBy | undefined {
    const page = kind === "owner" ? PAGES[harness] : undefined;
    return page === undefined ? undefined : { kind: "page", page };
}
