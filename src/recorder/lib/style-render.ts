import type { Render } from "@genesiscz/utils/recording-editor/style-library/pictures";
import { type FaceRun, faceAnswer, looksAnswerSchema, looksArgv } from "./library";

/** Draws one order of style pictures with the app's recorder face, run by `runFace`. */
export const renderLooks =
    (runFace: (argv: string[], signal: AbortSignal) => Promise<FaceRun>): Render =>
    async (orderPath, signal) => {
        const answer = faceAnswer(await runFace(looksArgv(orderPath), signal), looksAnswerSchema, "looks");

        if (!answer.ok) {
            throw new Error(answer.error ?? "the pictures of the styles could not be drawn");
        }
    };
