/**
 * Where an item hangs, as data (W-13): its plan parents from the top down. The one function every face of a path
 * reads (the search result, the list row, the board card and the board's swimlanes); `ItemPath.tsx` draws it. Pure,
 * so it is tested without a browser.
 */
import type { OutlineNode } from "@genesiscz/utils/work/tree";

export interface PathStep {
    ref: string;
    title: string;
}

export type PathNode = Pick<OutlineNode, "ref" | "title" | "above" | "type" | "via" | "parent">;

/** The ref of an item's plan parent. The outline names it as `above` on a row placed under it. */
export function parentOf(node: Pick<OutlineNode, "via" | "above" | "parent">): string | undefined {
    if (node.via === "parent" && node.above !== null) {
        return node.above;
    }

    return node.parent ?? undefined;
}

/**
 * The plan parents of a node in an outline, the top first, up to `root` (not included): a member of a handoff hangs
 * where its plan puts it, not under the handoff. It stops at a project's head (a read across projects names the
 * project apart) and at a parent the read did not bring.
 */
export function pathSteps(
    node: Pick<OutlineNode, "via" | "above" | "parent">,
    byRef: ReadonlyMap<string, PathNode>,
    root?: string
): PathStep[] {
    const steps: PathStep[] = [];
    let ref = parentOf(node);

    // The guard stops a cycle in a malformed result; a real path is never longer than the outline.
    while (ref !== undefined && ref !== root && steps.length < byRef.size) {
        const parent = byRef.get(ref);

        if (parent === undefined || parent.type === "project") {
            break;
        }

        steps.push({ ref: parent.ref, title: parent.title });
        ref = parentOf(parent);
    }

    return steps.reverse();
}

/** The words of a path, the top first ("atlas-web / Checkout redesign / Address step"): its tooltip and screen-reader text. */
export function pathWords(project: string | undefined, steps: readonly PathStep[]): string {
    return [project, ...steps.map((step) => step.title)].filter((part) => part !== undefined).join(" / ");
}
