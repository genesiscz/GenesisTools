import { describe, expect, it } from "bun:test";
import { sourcesWords, startedByWords, usageTagOf } from "./facts";

describe("the facts of one AI run", () => {
    it("says who started it", () => {
        expect(startedByWords({ kind: "page", page: "the hub, page Ask" })).toBe("You, in the hub, page Ask");
        expect(startedByWords({ kind: "command", command: "tools brain answer" })).toBe(
            "You, with the command tools brain answer"
        );
        expect(startedByWords({ kind: "schedule", task: "work-intake", every: "30 minutes" })).toBe(
            "The task work-intake of this Mac, every 30 minutes"
        );
        expect(startedByWords({ kind: "schedule", task: "work-intake", every: null })).toBe(
            "The task work-intake of this Mac"
        );

        const agent = { kind: "agent", harness: "claude", session: "s1", command: "tools brain answer" } as const;
        expect(startedByWords({ ...agent, title: "Sample shop" })).toBe(
            'The Claude Code session "Sample shop", with tools brain answer'
        );
        expect(startedByWords({ ...agent, harness: "unheard", title: null })).toBe(
            "An agent session of unheard, with tools brain answer"
        );
    });

    it("counts what is sent and leaves out what is not there", () => {
        const sources = [
            { count: 3, one: "note", many: "notes" },
            { count: 0, one: "mail", many: "mails" },
            { count: 1, one: "meeting", many: "meetings" },
        ];

        expect(sourcesWords(sources)).toBe("3 notes, 1 meeting");
        expect(sourcesWords([])).toBeNull();
    });

    it("puts the same words into the usage log, and never the text", () => {
        const tag = usageTagOf(
            {
                use: {
                    tool: "brain",
                    toolTitle: "Brain",
                    use: "answer",
                    title: "Answer a question",
                    covers: "answers to your questions",
                    notCovered: [],
                    offers: [],
                },
                purpose: 'To answer: "when is the launch?"',
                startedBy: { kind: "page", page: "the hub, page Ask" },
                sends: { sources: [{ count: 2, one: "note", many: "notes" }], text: "the whole text" },
            },
            "run-1"
        );

        expect(tag).toEqual({
            use: "answer",
            run: "run-1",
            about: 'To answer: "when is the launch?"',
            startedBy: "You, in the hub, page Ask",
            reads: "2 notes",
        });
    });
});
