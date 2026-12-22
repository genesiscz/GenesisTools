import type { ModelDoorDeps } from "../../models/door";
import { askModel } from "../../models/door";
import { nameVoicesTask } from "../../models/types";
import type { WordsInput, WordsLine, WordsWitness } from "./types";

/** The lines kept before and after each line of an open voice: who was called, and who answered. */
const CONTEXT_LINES = 3;

const SYSTEM = [
    "You name the anonymous voices of one recorded meeting from what is said in it.",
    "Each line of the transcript is: line number, voice id, text. A line without a voice has ? as its id.",
    "Look for people who are called by name just before a voice answers, for voices that introduce themselves, for the grammatical gender a speaker uses about themselves, and for who owns which task.",
    "A voice that calls a name, or speaks of that person, is not that person. A transcript can hold a few wrong lines, so weigh all lines of a voice.",
].join("\n");

/** The lines of the open voices with what was said around them, in the order of the meeting. */
export function linesAround(lines: readonly WordsLine[], open: ReadonlySet<string>): WordsLine[] {
    const kept = new Set<number>();
    for (const [at, { voice }] of lines.entries()) {
        if (voice === undefined || !open.has(voice)) {
            continue;
        }

        for (let near = Math.max(0, at - CONTEXT_LINES); near <= at + CONTEXT_LINES && near < lines.length; near++) {
            kept.add(near);
        }
    }

    return lines.filter((_, at) => kept.has(at));
}

/** Short ids for the prompt: a voice group's own id says nothing to a model and can be long. */
function aliasesOf(input: WordsInput): Map<string, string> {
    const voices = [...new Set(input.lines.flatMap((line) => (line.voice === undefined ? [] : [line.voice])))];
    return new Map(voices.map((voice, at) => [voice, `V${at + 1}`]));
}

/** Asks the model once, only about the voices the rules and the sound leave open. */
export function modelWitness(deps: ModelDoorDeps = {}): WordsWitness {
    return {
        id: "model",
        async name(input, scope, open) {
            const aliases = aliasesOf(input);
            const asked = [...aliases.keys()].filter((voice) => open === undefined || open.has(voice));
            if (asked.length === 0 || input.people.length === 0) {
                return { names: [] };
            }

            const around = linesAround(input.lines, new Set(asked));
            const shown = new Set(around.map(({ line }) => line));
            const prompt = around
                .map(({ line, voice, text }) => `${line} ${voice === undefined ? "?" : aliases.get(voice)}: ${text}`)
                .join("\n");
            const outcome = await askModel(
                nameVoicesTask({
                    system: SYSTEM,
                    prompt,
                    voices: asked.map((voice) => aliases.get(voice)!),
                    people: input.people.map((person) => person.name),
                }),
                scope,
                deps
            );
            const call = outcome.call === undefined ? {} : { call: outcome.call };
            if (!outcome.ok) {
                return { names: [], note: `The model did not name the open voices. ${outcome.text}`, ...call };
            }

            const voiceOf = new Map([...aliases].map(([voice, alias]) => [alias, voice]));
            return {
                names: outcome.value.names.flatMap(({ voice, person, confidence, lines }) =>
                    person === undefined
                        ? []
                        : [
                              {
                                  voice: voiceOf.get(voice)!,
                                  person,
                                  confidence,
                                  // A model can cite a line that it never saw.
                                  reasons: [{ rule: "model" as const, lines: lines.filter((line) => shown.has(line)) }],
                              },
                          ]
                ),
                ...call,
            };
        },
    };
}
