import { describe, expect, it } from "bun:test";
import { formatLocalDate, formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { csvCell, type ExportRow, formatMessages } from "../export";

function row(id: number, iso: string, fields: Partial<ExportRow> = {}): ExportRow {
    const date = new Date(iso);
    return {
        id,
        chat_id: "777",
        sender_id: null,
        text: null,
        media_desc: null,
        is_outgoing: 0,
        date_unix: date.getTime() / 1000,
        date_iso: date.toISOString(),
        ...fields,
    };
}

const localDay = (iso: string) => formatLocalDate(new Date(iso));
const localTime = (iso: string) => formatLocalDateTimeStamp(new Date(iso), { seconds: false }).slice(11);

describe("formatMessages md", () => {
    it("writes the title, one heading per local day and one item per message", () => {
        const first = "2026-03-10T12:00:00Z";
        const second = "2026-03-10T12:05:00Z";
        const nextDay = "2026-03-11T12:00:00Z";
        const md = formatMessages(
            [
                row(1, first, { text: "invented hello" }),
                row(2, second, { text: "invented reply\nsecond line", is_outgoing: 1 }),
                row(3, nextDay, { media_desc: "photo" }),
                row(4, nextDay, { text: "invented gone", is_deleted: 1 }),
            ],
            "md",
            "Invented Person"
        );

        expect(md).toBe(
            [
                "# Invented Person",
                "",
                `## ${localDay(first)}`,
                "",
                `- ${localTime(first)} **Invented Person**: invented hello`,
                `- ${localTime(second)} **You**: invented reply`,
                "  second line",
                "",
                `## ${localDay(nextDay)}`,
                "",
                `- ${localTime(nextDay)} **Invented Person**: _[photo]_`,
                `- ${localTime(nextDay)} **Invented Person**: invented gone ~~deleted~~`,
                "",
            ].join("\n")
        );
    });

    it("names each sender of a group, and user <id> for a sender without a name", () => {
        const at = "2026-03-10T12:00:00Z";
        const md = formatMessages(
            [
                row(1, at, { sender_id: "5001", text: "invented a" }),
                row(2, at, { sender_id: "5002", text: "invented b" }),
                row(3, at, { sender_id: "5003", text: "invented c" }),
                row(4, at, { sender_id: "5009", text: "invented mine", is_outgoing: 1 }),
                row(5, at, { text: "invented no sender" }),
            ],
            "md",
            "Invented Group",
            new Map([
                ["5001", "Invented Ada"],
                ["5002", "Invented Bob"],
            ])
        );
        const labels = md
            .split("\n")
            .filter((line) => line.startsWith("- "))
            .map((line) => line.match(/\*\*(.+?)\*\*/)?.[1]);

        expect(labels).toEqual(["Invented Ada", "Invented Bob", "user 5003", "You", "Invented Group"]);
    });

    it("keeps the json output a plain array of the rows, the same text as one stringify", () => {
        const rows = [
            row(1, "2026-03-10T12:00:00Z", { text: "invented" }),
            row(2, "2026-03-10T12:01:00Z", { text: "invented\ntwo lines" }),
        ];

        expect(SafeJSON.parse(formatMessages(rows, "json", "Invented Person"))).toEqual(rows);
        expect(formatMessages(rows, "json", "Invented Person")).toBe(SafeJSON.stringify(rows, null, 2));
        expect(formatMessages([], "json", "Invented Person")).toBe("[]");
    });

    it("escapes Markdown in the title, the sender names, the text and the media description", () => {
        const at = "2026-03-10T12:00:00Z";
        const md = formatMessages(
            [row(1, at, { sender_id: "5001", text: "Use <token> *here*", media_desc: "file_a.pdf" })],
            "md",
            "Invented [Group]",
            new Map([["5001", "Ada_B"]])
        );

        expect(md.split("\n")[0]).toBe("# Invented \\[Group\\]");
        expect(md).toContain(`**Ada\\_B**: Use \\<token\\> \\*here\\* _[file\\_a\\.pdf]_`);
    });
});

describe("csvCell", () => {
    it("prefixes a value a spreadsheet would read as a formula and doubles quotes", () => {
        expect(["=SUM(A1)", "+1", "-2", "@cmd", "\tx", 'plain "quoted"'].map(csvCell)).toEqual([
            "'=SUM(A1)",
            "'+1",
            "'-2",
            "'@cmd",
            "'\tx",
            'plain ""quoted""',
        ]);
    });
});
