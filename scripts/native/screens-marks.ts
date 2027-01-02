/**
 * The frames of the parts that a screenshot marks, taken from the names of the controls: the app writes them beside a
 * `--snapshot` that also has `--snapshot-names`, in points from the top left of the window.
 */
export type MarkKind = "new" | "changed" | "look";

export interface MarkSpec {
    /** Identifiers or words of controls. "Text*" matches a name that begins with "Text". */
    names: string[];
    label: string;
    kind: MarkKind;
    /** Only the first control that fits, for a control that every row repeats: a label at each would hide the row above. */
    isFirst?: boolean;
    /** More points under the control, when its words reach further down than its frame. */
    foot?: number;
}

export interface Mark {
    x: number;
    y: number;
    w: number;
    h: number;
    label: string;
    kind: MarkKind;
}

interface Frame {
    x: number;
    y: number;
    w: number;
    h: number;
}

export interface NamedTree {
    window: { width: number; height: number };
    nodes: { role?: string; name?: string; identifier?: string; frame?: Frame }[];
}

/** Space around the marked part, in points. */
const MARGIN = 5;

function framesOf(tree: NamedTree, name: string): Frame[] {
    const prefix = name.endsWith("*") ? name.slice(0, -1) : null;
    const fits = (word: string | undefined) =>
        word !== undefined && (prefix === null ? word === name : word.startsWith(prefix));
    // The window is named after its page, and its frame would swallow the mark.
    const parts = tree.nodes.filter((node) => node.role !== "AXWindow");
    const byId = parts.filter((node) => fits(node.identifier));
    const found = byId.length > 0 ? byId : parts.filter((node) => fits(node.name));

    return found.flatMap((node) => (node.frame && node.frame.w > 0 && node.frame.h > 0 ? [node.frame] : []));
}

/** The marks of the specs, in pixels of the picture. Throws when a name is not in the window. */
export function marksFrom(
    tree: NamedTree,
    specs: readonly MarkSpec[],
    picture: { width: number; height: number }
): Mark[] {
    const scale = picture.width / tree.window.width;

    return specs.map((spec) => {
        const missing: string[] = [];
        const frames = spec.names.flatMap((name) => {
            const found = framesOf(tree, name);

            if (found.length === 0) {
                missing.push(name);
            }

            return found;
        });

        if (missing.length > 0) {
            throw new Error(`no control with the name ${missing.join(", ")} (mark "${spec.label}")`);
        }

        return around(spec.isFirst ? frames.slice(0, 1) : frames, spec);
    });

    function around(frames: readonly Frame[], spec: MarkSpec): Mark {
        const left = Math.max(0, Math.round((Math.min(...frames.map((f) => f.x)) - MARGIN) * scale));
        const top = Math.max(0, Math.round((Math.min(...frames.map((f) => f.y)) - MARGIN) * scale));
        const right = Math.min(picture.width, Math.round((Math.max(...frames.map((f) => f.x + f.w)) + MARGIN) * scale));
        const bottom = Math.min(
            picture.height,
            Math.round((Math.max(...frames.map((f) => f.y + f.h)) + MARGIN + (spec.foot ?? 0)) * scale)
        );

        if (right <= left || bottom <= top) {
            throw new Error(`the part of the mark "${spec.label}" stands outside the picture`);
        }

        return { x: left, y: top, w: right - left, h: bottom - top, label: spec.label, kind: spec.kind };
    }
}
