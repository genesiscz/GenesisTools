import type { HandleDescriptor, MethodDescriptor } from "@genesiscz/utils/api-descriptor";

/** What an area may do beside its answer. */
export interface Eyes {
    /** Shows a picture to whoever asked; its path is in the answer too. */
    show(path: string): Promise<void>;
    /** One sentence beside the answer: a note, or how far a long call is. */
    say(text: string): void;
}

/** The functions behind the methods of an area. "words.fix" is a function on the function `words`. */
export type AreaCalls = Record<string, (...args: never[]) => unknown>;

/**
 * One part of what an agent can do with clips, such as the channels or the publishing. It is a file in `areas/` and a
 * line in `api.ts`: the REPL toolset, the MCP group and the help are made from the list.
 */
export interface AgentArea {
    /** Its name under `clips`: `clips.channels.list()`. Null: its methods stand on `clips` itself. */
    name: string | null;
    /** One sentence for the MCP tool. */
    about: string;
    methods: readonly MethodDescriptor[];
    /** The objects that its methods answer, such as one clip. */
    handles?: readonly HandleDescriptor[];
    /** What somebody has to know before the first call. */
    notes?: readonly string[];
    calls(eyes: Eyes): AreaCalls;
}
