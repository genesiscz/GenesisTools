/**
 * What the caller may do here, from the store's own `about`: a control whose method the store would refuse, or that
 * needs a capability the host lacks, is not on the page. The store derives both lists from its needs table, so the
 * client never lists a method by hand.
 */
import { workQuery } from "@app/work/ui/lib/hooks";
import type { WorkMethodName } from "@genesiscz/utils/work/api";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import type { Capability } from "@genesiscz/utils/work/hosting/needs";
import { useQuery } from "@tanstack/react-query";

export type CanNeed = Capability | { method: WorkMethodName };

type About = WorkResults["about"];

/** The store's answer of `about`. It changes only with the host or the caller's access, so a tab reads it once. */
export function aboutQuery() {
    return { ...workQuery("about", {}), staleTime: Number.POSITIVE_INFINITY };
}

/** True when the store would take the need: the method is not refused, and the host has the capability. */
export function canOf(about: About, need: CanNeed): boolean {
    if (typeof need === "string") {
        return about.cannot[need] === undefined;
    }

    return about.refused[need.method] === undefined;
}

/**
 * True when the caller may use the control. Until the store answers it is false, so a control that would be refused
 * never shows for a moment. A store of an older build without `about` refuses nothing it knows, so its controls show;
 * so do they when the read failed, and the call's own refusal then shows under the control.
 */
export function useCan(need: CanNeed): boolean {
    const about = useQuery(aboutQuery());

    if (about.data !== undefined) {
        return canOf(about.data, need);
    }

    return about.isError;
}
