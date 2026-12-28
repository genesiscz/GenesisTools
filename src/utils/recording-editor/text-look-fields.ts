import { z } from "zod";
import { textLookSchema } from "./text-look";

/** One value of a text look: what a control for it has to offer. */
export interface TextLookField {
    /** "outline.#.width": # is a place in a list. */
    path: string;
    kind: "number" | "choice" | "flag" | "color" | "text";
    least?: number;
    most?: number;
    options?: string[];
    /** Neither the look nor a part that it has needs it, and nothing is filled in for it. */
    optional?: true;
}

interface Node {
    type?: string;
    properties?: Record<string, Node>;
    required?: string[];
    items?: Node;
    enum?: string[];
    pattern?: string;
    minimum?: number;
    maximum?: number;
    default?: unknown;
}

const nodeSchema: z.ZodType<Node> = z.lazy(() =>
    z.object({
        type: z.string().optional(),
        properties: z.record(z.string(), nodeSchema).optional(),
        required: z.array(z.string()).optional(),
        items: nodeSchema.optional(),
        enum: z.array(z.string()).optional(),
        pattern: z.string().optional(),
        minimum: z.number().optional(),
        maximum: z.number().optional(),
        default: z.unknown().optional(),
    })
);

function kindOf(node: Node): TextLookField["kind"] {
    if (node.enum) {
        return "choice";
    }

    if (node.type === "boolean") {
        return "flag";
    }

    if (node.type === "string") {
        return node.pattern?.includes("{6}") ? "color" : "text";
    }

    return "number";
}

function fieldsOf(node: Node, path: string, optional: boolean): TextLookField[] {
    if (node.properties) {
        return Object.entries(node.properties).flatMap(([name, child]) => {
            const isFilled = child.default !== undefined || node.required?.includes(name) === true;
            return fieldsOf(child, path ? `${path}.${name}` : name, !isFilled);
        });
    }

    if (node.items) {
        return fieldsOf(node.items, `${path}.#`, false);
    }

    return [
        {
            path,
            kind: kindOf(node),
            ...(node.minimum === undefined ? {} : { least: node.minimum }),
            ...(node.maximum === undefined ? {} : { most: node.maximum }),
            ...(node.enum ? { options: node.enum } : {}),
            ...(optional ? { optional: true as const } : {}),
        },
    ];
}

/** Every value of `textLookSchema`, so that the app can be held to a control for each one. */
export function textLookFields(): TextLookField[] {
    return fieldsOf(nodeSchema.parse(z.toJSONSchema(textLookSchema, { io: "input" })), "", false);
}
