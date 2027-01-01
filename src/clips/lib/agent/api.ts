import { defineApi, type MethodDescriptor } from "@genesiscz/utils/api-descriptor";
import { callsHere } from "../work-here";
import type { AgentArea, AreaCalls, Eyes } from "./area";
import { browseArea } from "./areas/browse";
import { channelsArea } from "./areas/channels";
import { clipsArea } from "./areas/clips";
import { compilationsArea } from "./areas/compilations";
import { publishingArea } from "./areas/publishing";
import { studioArea } from "./areas/studio";
import { workArea } from "./areas/work";

/** What an agent can do with clips, one file for each area. A new area is a file in `areas/` and a line here. */
export const AREAS: readonly AgentArea[] = [
    clipsArea,
    compilationsArea,
    browseArea,
    studioArea,
    channelsArea,
    publishingArea,
    workArea,
];

/** The functions of an area. Each call works in the register, so "Stop all" ends it in the program of an agent too. */
export const areaCalls = (area: AgentArea, eyes: Eyes): AreaCalls =>
    callsHere(area.name ? `clips.${area.name}` : "clips", area.calls(eyes));

const named = ({ name, methods }: AgentArea): MethodDescriptor[] =>
    methods.map((method) => (name ? { ...method, name: `${name}.${method.name}` } : method));

/** The same API for the REPL toolset `clips` and for the MCP group. */
export const clipsApi = defineApi({
    id: "clips",
    global: "clips",
    title: "Clips",
    summary:
        "Make a finished 9:16 clip from a stream: start one from an address, a file or a found moment, look at strips of the result, change anything, check it like an editor and export it with its caption.",
    methods: AREAS.flatMap(named),
    handles: AREAS.flatMap((area) => area.handles ?? []),
    notes: AREAS.flatMap((area) => area.notes ?? []),
});

/** The functions behind `clipsApi`, as the global `clips` has them. */
export function clipsCalls(eyes: Eyes): AreaCalls & Record<string, unknown> {
    return Object.assign(
        {},
        ...AREAS.map((area) => (area.name ? { [area.name]: areaCalls(area, eyes) } : areaCalls(area, eyes)))
    );
}
