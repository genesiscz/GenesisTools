import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import { out } from "@genesiscz/utils/logger";
import { MacCalendar } from "@genesiscz/utils/macos/apple-calendar";
import { Command } from "commander";
import { registerListCommand } from "./list";
import { registerSearchCommand } from "./search";

/**
 * `calendar search` found no past event and said only "No events found matching your query", because it read from now to
 * 30 days later and never said so. EventKit is mocked: no test here reads the real calendar.
 */
const DAY_MS = 24 * 60 * 60_000;
let printed: string[];
let println: Mock<typeof out.println>;
let search: Mock<typeof MacCalendar.searchEvents>;
let list: Mock<typeof MacCalendar.listEvents>;

function programWith(register: (program: Command) => void): Command {
    const program = new Command();
    register(program);

    return program;
}

function helpOf(program: Command, name: string): string {
    let text = "";
    const command = program.commands.find((candidate) => candidate.name() === name);
    command?.configureOutput({ writeOut: (chunk) => (text += chunk) });
    command?.outputHelp();

    return text;
}

beforeEach(() => {
    printed = [];
    println = spyOn(out, "println").mockImplementation((line: string) => {
        printed.push(line);
    });
    search = spyOn(MacCalendar, "searchEvents").mockResolvedValue([]);
    list = spyOn(MacCalendar, "listEvents").mockResolvedValue([]);
});

afterEach(() => {
    println.mockRestore();
    search.mockRestore();
    list.mockRestore();
});

describe("calendar search", () => {
    it("says its default range in the help", () => {
        const help = helpOf(programWith(registerSearchCommand), "search");

        expect(help).toContain("default: now");
        expect(help).toContain("default: 30 days after --from");
        expect(help).toContain("from now to 30 days later");
        expect(help).toContain("Pass --from");
    });

    it("names the range it read when it finds nothing, and searches exactly that range", async () => {
        const before = Date.now();
        await programWith(registerSearchCommand).parseAsync(["search", "standup"], { from: "user" });

        const range = search.mock.calls[0][1];

        expect(range?.from?.getTime()).toBeGreaterThanOrEqual(before);
        expect((range?.to?.getTime() ?? 0) - (range?.from?.getTime() ?? 0)).toBe(30 * DAY_MS);
        expect(printed).toHaveLength(1);
        expect(printed[0]).toMatch(/^No events found matching "standup" between \d{4}-\d{2}-\d{2} \d{2}:\d{2} and /);
        expect(printed[0]).toContain("from now to 30 days later");
        expect(printed[0]).toContain("Pass --from");
    });

    it("names the range a user gave", async () => {
        await programWith(registerSearchCommand).parseAsync(
            ["search", "standup", "--from", "2026-11-25", "--to", "2026-11-30"],
            { from: "user" }
        );

        expect(printed[0]).toMatch(/between 2026-11-25 \d{2}:\d{2} and 2026-11-30 23:59\./);
    });
});

describe("calendar list", () => {
    it("says its default range in the help and in an empty result", async () => {
        const program = programWith(registerListCommand);

        expect(helpOf(program, "list")).toContain("from now to 30 days later");

        await program.parseAsync(["list"], { from: "user" });

        expect(printed[0]).toMatch(/^No events found between \d{4}-\d{2}-\d{2} \d{2}:\d{2} and /);
        expect(list).toHaveBeenCalledTimes(1);
    });

    it("keeps json output an empty array", async () => {
        await programWith(registerListCommand).parseAsync(["list", "-f", "json"], { from: "user" });

        expect(printed).toEqual(["[]"]);
    });
});
