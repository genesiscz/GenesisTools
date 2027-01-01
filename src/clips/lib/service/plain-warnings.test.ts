import { expect, test } from "bun:test";
import { opTimeWarnings } from "@genesiscz/utils/recording-editor/project";
import { plainWarnings } from "./plain-warnings";

test("a person reads no command, and nothing about a part that is cut away", () => {
    expect(
        plainWarnings([
            'The text "one two" (0 to 1.7 s) never shows: that time is cut from the movie; movie.untext("t1") removes it',
            'The text "ne" (26.8 to 27.3 s) loses 0.3 s of its 0.5 s to a cut and plays for 0.2 s',
            'The text "three" shows for only 0.2 s; movie.retime({ id: "t2", to: 4 }) fixes it',
            "The song is shorter than the clip.",
            "acting-captions-0 holds what you typed into it: only its untouched texts took the correction.",
        ])
    ).toEqual([
        'The text "three" shows for only 0.2 s.',
        "The song is shorter than the clip.",
        "The lines that you wrote yourself keep their words, and every other one took the correction.",
    ]);
});

test("a caption that runs a moment past the end of the clip is cut there, and nobody is told", () => {
    const engine = [
        ...opTimeWarnings({ op: "text", text: "alice", from: 1, to: 102.71 }, 102_700_000),
        ...opTimeWarnings({ op: "layer", id: "l1", endUs: 102_710_000 }, 102_700_000),
    ];
    expect(engine).toHaveLength(2);
    expect(plainWarnings(engine)).toEqual([]);
});
