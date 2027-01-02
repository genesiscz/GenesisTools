import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { GO_ON_IS_HIS, goOnWithWork, stopAllWork, stopOneJob, workNow } from "../../work-desk";
import type { AgentArea } from "../area";

const none = z.object({}).strict();

/** The queue of the app: what runs, what waits and why, and Stop. */
export const workArea: AgentArea = {
    name: "work",
    about: "What the clips app does now, what waits and why, and Stop all.",
    methods: [
        defineMethod({
            name: "list",
            params: none,
            result: z.unknown(),
            resultName: "{ say, paused, running: { id, what, by, say, share? }[], waiting: same rows, beside, ended }",
            doc: "What runs, what waits and why, what works beside the jobs, and the last ones that ended. paused: somebody stopped all work, and then nothing loads and no program starts here either.",
            effect: "read",
        }),
        defineMethod({
            name: "stop",
            params: z.object({ id: z.string().min(1) }).strict(),
            positional: ["id"],
            result: z.unknown(),
            resultName: "its row of list()",
            doc: "Stops one job, by its id from list(). What is finished stays.",
            effect: "reversible",
        }),
        defineMethod({
            name: "stopAll",
            params: none,
            result: z.unknown(),
            resultName: "{ say }",
            doc: "Stops everything that works or loads for the clips on this Mac: the jobs, what the pages load, commands and agents. Only the person can press Go on afterwards, so do it when he asked for it or when the Mac has to be quiet.",
            effect: "reversible",
        }),
        defineMethod({
            name: "goOn",
            params: none,
            result: z.unknown(),
            resultName: "never for an agent",
            doc: `Refused for an agent. ${GO_ON_IS_HIS}`,
            effect: "reversible",
        }),
    ],
    calls: () => ({
        list: () => workNow(),
        stop: (id: string) => stopOneJob(id),
        stopAll: () => stopAllWork(),
        goOn: () => goOnWithWork(),
    }),
};
