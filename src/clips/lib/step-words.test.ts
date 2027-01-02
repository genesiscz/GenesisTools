import { describe, expect, test } from "bun:test";
import { EDIT_OP_NAMES } from "@genesiscz/utils/recording-editor/project";
import { stepWords } from "./step-words";

describe("the name of a step", () => {
    test("a list of operations reads as what they change, each thing once", () => {
        expect(stepWords("setText")).toBe("Text");
        expect(stepWords("cut")).toBe("Cut");
        expect(stepWords("setText, text, layerAdd, grade")).toBe("Text, picture, colour");
    });

    test("no operation shows its name from the code", () => {
        for (const op of EDIT_OP_NAMES) {
            expect(stepWords(op)).toMatch(/^[A-Z][a-z]+(?: [a-z]+)*$/u);
        }
    });

    test("a name that somebody wrote stays", () => {
        expect(stepWords("Zoom on the reaction")).toBe("Zoom on the reaction");
        expect(stepWords('wrote "cut, now"')).toBe('wrote "cut, now"');
        expect(stepWords("")).toBe("");
    });
});
