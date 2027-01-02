import { existsSync } from "node:fs";
import { everyPercent, modelSize } from "@genesiscz/utils/ai/local/artifacts/model-files";
import { shellQuote } from "@genesiscz/utils/shell/quote";
import { voiceLearner } from "./learners";
import { assertLoads, type LearnerOf, localLearners, NO_LEARNER_PROGRAM } from "./own-voice";
import type { VoiceModelState } from "./schemas";
import { choosePart, usesPart } from "./settings";
import { listLearnedVoices } from "./store";
import type { VoiceLearner, VoiceModel, VoiceModelPart } from "./types";

/** The models that learn and speak on this Mac: what each one is, what of it is here, and its parts loaded or taken away. */

const sizeOf = (bytes: number) => ({ bytes, size: modelSize(bytes) });

function modelsHere(learnerOf: LearnerOf): { learner: VoiceLearner; model: VoiceModel }[] {
    return localLearners().flatMap(({ provider }) => {
        const learner = learnerOf(provider);
        return learner.model ? [{ learner, model: learner.model }] : [];
    });
}

/** Why a part has to stay, or null. A voice that was learned speaks only while the part that speaks is here. */
function staysWhy({ role }: VoiceModelPart, { provider }: VoiceLearner): string | null {
    const isNeeded = role === "speaks" && listLearnedVoices().some((voice) => voice.provider === provider);
    return isNeeded ? "Your voices speak with it." : null;
}

export async function voiceModels(learnerOf: LearnerOf = voiceLearner): Promise<VoiceModelState[]> {
    return Promise.all(
        modelsHere(learnerOf).map(async ({ learner, model }) => {
            const { id, maker, licence, parameters, languages, about, page } = model;
            const sizes = new Map(model.parts.map((part) => [part.id, model.size(part.id)]));
            const here = [...sizes.values()].reduce((sum, size) => sum + size.here, 0);
            const { blocked } = await learner.needs();
            const isBuilt = !blocked || !model.build || !existsSync(model.build.script);
            return {
                ...{ id, title: learner.title, maker, licence, parameters, languages, about, page },
                folder: existsSync(model.dir()) ? model.dir() : null,
                here: here > 0 ? sizeOf(here) : null,
                why: blocked ? NO_LEARNER_PROGRAM : null,
                build: isBuilt ? null : { command: `sh ${shellQuote(model.build.script)}`, about: model.build.about },
                parts: model.parts.map((part) => {
                    const { whole, missing } = model.size(part.id);
                    return {
                        id: part.id,
                        title: part.title,
                        about: part.about,
                        size: sizeOf(whole),
                        missing: missing > 0 ? sizeOf(missing) : null,
                        inUse: part.role === "choice" ? missing === 0 && usesPart(id, part.id) : null,
                        stays: staysWhy(part, learner),
                    };
                }),
            };
        })
    );
}

export interface ModelPart {
    model: string;
    part: string;
}

function found({ model: id, part: partId }: ModelPart, learnerOf: LearnerOf) {
    const row = modelsHere(learnerOf).find(({ model }) => model.id === id);
    const part = row?.model.parts.find((known) => known.id === partId);

    if (!row || !part) {
        throw new Error(`There is no part "${partId}" of a model "${id}" here`);
    }

    return { ...row, part };
}

/** For a person: "Speaks with the full-size sound, ZONOS3-Mini". */
export function partTitle(which: ModelPart, learnerOf: LearnerOf = voiceLearner): string {
    const { learner, part } = found(which, learnerOf);
    return `${part.title}, ${learner.title}`;
}

/** Loads what is missing of a part. The caller has the yes of a person to `loadsBytes`. One that is a choice is then chosen. */
export async function loadModelPart({
    loadsBytes,
    signal,
    progress,
    learnerOf = voiceLearner,
    ...which
}: ModelPart & {
    loadsBytes: number;
    signal?: AbortSignal;
    progress?(share: number | null, words: string): void;
    learnerOf?: LearnerOf;
}): Promise<void> {
    const { learner, model, part } = found(which, learnerOf);

    if ((await learner.needs()).blocked) {
        throw new Error(NO_LEARNER_PROGRAM);
    }

    const { missing } = model.size(part.id);
    assertLoads(missing, loadsBytes);

    if (missing > 0) {
        const words = `Loading ${modelSize(missing)}`;
        progress?.(null, words);
        await model.load(part.id, { signal, onBytes: everyPercent((share) => progress?.(share, words)) });
    }

    if (part.role === "choice") {
        choosePart({ model: model.id, part: part.id, on: true });
    }
}

/** To the trash of `tools rm`. The learned voices stay, and a part that they need to speak is refused. */
export async function removeModelPart(which: ModelPart, learnerOf: LearnerOf = voiceLearner): Promise<void> {
    const { learner, model, part } = found(which, learnerOf);
    const stays = staysWhy(part, learner);

    if (stays) {
        throw new Error(`This part stays. ${stays}`);
    }

    if (part.role === "choice") {
        choosePart({ model: model.id, part: part.id, on: false });
    }

    await model.remove(part.id);
}

/** Speaks with a part that is a choice, or without it. */
export function chooseModelPart(
    { on, ...which }: ModelPart & { on: boolean },
    learnerOf: LearnerOf = voiceLearner
): void {
    const { model, part } = found(which, learnerOf);

    if (part.role !== "choice") {
        throw new Error(`"${part.title}" is no choice: it is used whenever it is needed`);
    }

    if (on && model.size(part.id).missing > 0) {
        throw new Error("This part is not on this Mac yet. Load it first.");
    }

    choosePart({ model: model.id, part: part.id, on });
}
