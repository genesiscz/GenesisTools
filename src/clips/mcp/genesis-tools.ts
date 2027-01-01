import { jsonSchemaOf, type MethodDescriptor, methodSignature } from "@genesiscz/utils/api-descriptor";
import { SafeJSON } from "@genesiscz/utils/json";
import type { ToolEntry } from "@genesiscz/utils/mcp/tool-entry";
import type { LoadedToolGroup } from "@genesiscz/utils/mcp/tool-group";
import { AREAS, areaCalls } from "../lib/agent/api";
import type { AgentArea, Eyes } from "../lib/agent/area";
import { clipMethods, effectMethods } from "../lib/agent/clip-methods";
import { clipHandle } from "../lib/agent/handle";
import { clipIdOf } from "../lib/agent/start";

const signature = (method: MethodDescriptor) => methodSignature("", method).replace(/^\./, "");
const linesOf = (methods: readonly MethodDescriptor[]) =>
    methods.map((method) => `- ${signature(method)}: ${method.doc}`).join("\n");

const annotations = (methods: readonly MethodDescriptor[], openWorld: boolean) => ({
    readOnlyHint: methods.every((method) => method.effect === "read"),
    destructiveHint: false,
    openWorldHint: openWorld,
});

const isRecord = (value: unknown): value is object =>
    typeof value === "object" && value !== null && !Array.isArray(value);

function record(value: unknown): Record<string, unknown> {
    return isRecord(value) ? { ...value } : {};
}

/** `{ from, to, dry }` is what a model writes for `cut(from, to, { dry })`, so the names that are no parameter are options. */
export function withOptions(
    { positional }: MethodDescriptor,
    params: Record<string, unknown>
): Record<string, unknown> {
    // Options that are no object stay as they are, so that the schema refuses them and nothing runs on defaults.
    if (!positional?.includes("options") || (params.options !== undefined && !isRecord(params.options))) {
        return params;
    }

    const own = Object.entries(params).filter(([key]) => positional.includes(key));
    const loose = Object.entries(params).filter(([key]) => !positional.includes(key));
    return loose.length === 0
        ? params
        : { ...Object.fromEntries(own), options: { ...Object.fromEntries(loose), ...record(params.options) } };
}

/** Calls a method with its parameters by name, checked against the same schema as in the REPL. */
async function callMethod(target: object, method: MethodDescriptor, params: unknown): Promise<unknown> {
    if (params !== undefined && !isRecord(params)) {
        throw new Error(`params: an object of the parameters by their names. Expected ${signature(method)}`);
    }

    const parsed = method.params.safeParse(withOptions(method, record(params)));

    if (!parsed.success) {
        const problems = parsed.error.issues.map((issue) => `${issue.path.join(".") || "params"}: ${issue.message}`);
        throw new Error(`${problems.join("; ")}. Expected ${signature(method)}`);
    }

    const values = record(parsed.data);
    const args = method.positional ? method.positional.map((key) => values[key]) : [values];
    const call: unknown = method.name
        .split(".")
        .reduce<unknown>((value, key) => (value ? Reflect.get(Object(value), key) : undefined), target);

    if (typeof call !== "function") {
        throw new Error(`${method.name} is not there`);
    }

    return Reflect.apply(call, target, args);
}

/** The answer as text, below what the call said on its way. A picture is a path in the answer: the host opens it. */
async function answered(work: (eyes: Eyes) => Promise<unknown>): Promise<string> {
    const said: string[] = [];
    const value = await work({
        show: async () => undefined,
        say: (text) => {
            said.push(text);
        },
    });
    return [...said, typeof value === "string" ? value : SafeJSON.stringify(value)].join("\n");
}

function methodNamed(methods: readonly MethodDescriptor[], name: unknown): MethodDescriptor {
    const method = methods.find((item) => item.name === name);

    if (method) {
        return method;
    }

    const tool = clipMethods.some((item) => item.name === name) ? " It is in the other tool of a clip." : "";
    throw new Error(`No method ${name} here.${tool} There are: ${methods.map((item) => item.name).join(", ")}`);
}

const methodInput = (methods: readonly MethodDescriptor[]) => ({
    method: { type: "string", enum: methods.map((method) => method.name) },
    params: { type: "object", additionalProperties: true, description: "the method's parameters by their names" },
});

const CLIP_INPUT = {
    clip: { type: "string", description: "id, part of the id, words of the title, or a streamer (with n)" },
    n: { type: "integer", minimum: 1, description: "which one of the streamer, from clips_list" },
};

const clipOf = ({ clip, n }: Record<string, unknown>, eyes: Eyes) =>
    clipHandle(clipIdOf(String(clip), typeof n === "number" ? n : undefined), eyes);

function clipTool(methods: readonly MethodDescriptor[], about: string): ToolEntry {
    return {
        description: `${about} Seconds are the clip's own, places are shares of the picture. A picture comes back as a path: open it with your file viewer. Methods:\n${linesOf(methods)}`,
        inputSchema: {
            type: "object",
            properties: { ...CLIP_INPUT, ...methodInput(methods) },
            required: ["clip", "method"],
        },
        annotations: annotations(methods, false),
        handler: (args) =>
            answered(async (eyes) => {
                const known = methodNamed(methods, args.method);
                return callMethod(clipOf(args, eyes), known, args.params);
            }),
    };
}

function effectTool(): ToolEntry {
    return {
        description: `One effect of a clip: what can be set, when it comes by itself, and why. clips_look { method: "effects" } lists them. Methods:\n${linesOf(effectMethods)}`,
        inputSchema: {
            type: "object",
            properties: {
                ...CLIP_INPUT,
                effect: { type: "string", description: 'its id ("punch-in-66") or its name ("punch-in")' },
                ...methodInput(effectMethods),
            },
            required: ["clip", "effect", "method"],
        },
        annotations: annotations(effectMethods, false),
        handler: (args) =>
            answered(async (eyes) => {
                const known = methodNamed(effectMethods, args.method);
                return callMethod(clipOf(args, eyes).effect(String(args.effect)), known, args.params);
            }),
    };
}

/** An area with a name is one tool with its methods in it, so that the list of tools stays short. */
function areaTool(area: AgentArea): ToolEntry {
    const { about, methods } = area;
    return {
        description: `${about} Methods:\n${linesOf(methods)}`,
        inputSchema: { type: "object", properties: methodInput(methods), required: ["method"] },
        annotations: annotations(methods, true),
        handler: ({ method, params }) =>
            answered(async (eyes) => callMethod(areaCalls(area, eyes), methodNamed(methods, method), params)),
    };
}

/** `open` gives an object to a REPL. Here each call names its clip, and a new clip is told by its id. */
function ownTools(area: AgentArea): Array<[string, ToolEntry]> {
    return area.methods
        .filter((method) => method.name !== "open")
        .map((method) => [
            `clips_${method.name}`,
            {
                description: method.doc,
                inputSchema: { ...jsonSchemaOf(method.params) },
                annotations: annotations([method], true),
                handler: (args) =>
                    answered(async (eyes) => {
                        const value = await callMethod(areaCalls(area, eyes), method, args);
                        return method.resultName === "Clip" ? { clip: Reflect.get(Object(value), "id") } : value;
                    }),
            },
        ]);
}

/** The same methods as the REPL toolset `clips`, made from the same list of areas. */
export function toolGroup(): LoadedToolGroup {
    const entries: Record<string, ToolEntry> = {};

    for (const area of AREAS) {
        for (const [name, entry] of area.name ? [[`clips_${area.name}`, areaTool(area)] as const] : ownTools(area)) {
            entries[name] = entry;
        }
    }

    // An object cannot be handed over here, so the methods of one effect are a tool of their own.
    const own = clipMethods.filter((method) => method.name !== "effect");
    entries.clips_effect = effectTool();
    entries.clips_look = clipTool(
        own.filter((method) => method.effect === "read"),
        "Looks at one clip."
    );
    entries.clips_change = clipTool(
        own.filter((method) => method.effect !== "read"),
        "Changes one clip, or exports it. Every change can be undone."
    );
    return { entries };
}
