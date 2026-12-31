#!/usr/bin/env bun

import { whoIsCallingHere } from "@genesiscz/utils/agent/caller-identity";
import { toCliCommands } from "@genesiscz/utils/api-descriptor/cli";
import { runTool } from "@genesiscz/utils/cli";
import { out } from "@genesiscz/utils/logger";
import { Command } from "commander";
import { type BrainMethodName, brainApi, brainMethods } from "./lib/api";
import { brainText } from "./lib/render";
import { Brain } from "./lib/service";
import { BrainRefusal } from "./lib/types";

const program = new Command()
    .name("brain")
    .description(
        "One question to your notes, work items, agent sessions, meetings, mail and Teams, with the place of each find"
    );

const isMethod = (name: string): name is BrainMethodName => Object.hasOwn(brainMethods, name);

toCliCommands(brainApi, program, {
    positional: { ask: ["question"], answer: ["question"], use: ["source"] },
    extra: () => [{ flags: "--json", description: "print the result as JSON" }],
    async run(name, params, extra) {
        if (!isMethod(name)) {
            throw new Error(`no method ${name}`);
        }

        try {
            const result = await new Brain({ reader: whoIsCallingHere().isInAgent ? "model" : "owner" }).call(
                name,
                params
            );

            if (extra.json === true) {
                out.result(result);
            } else {
                out.println((brainText[name] as (value: typeof result) => string)(result));
            }
        } catch (error) {
            if (!(error instanceof BrainRefusal)) {
                throw error;
            }

            out.log.error([error.message, error.fix].filter(Boolean).join(" "));
            process.exitCode = 1;
        }
    },
});

await runTool(program, { tool: "brain" });
