import { describe, expect, test } from "bun:test";
import { describeSystemEvent, namesInSystemEvent } from "./system-event";

const NAMES: Record<string, string> = { "8:orgid:a": "Ada Lovelace", "8:orgid:b": "Bob Stone" };
const nameOf = (mri: string | null | undefined) => (mri ? (NAMES[mri] ?? null) : null);
const event = (messageType: string, html: string) => ({ messageType, html, text: "" });

describe("describeSystemEvent", () => {
    test("names who added whom and counts the people without a name", () => {
        const html =
            "<addmember><eventtime>1</eventtime><initiator>8:orgid:a</initiator>" +
            "<target>8:orgid:b</target><target>8:orgid:x</target><target>8:orgid:b</target></addmember>";
        expect(describeSystemEvent(event("ThreadActivity/AddMember", html), nameOf)).toBe(
            "Ada Lovelace added Bob Stone and 1 more"
        );
    });

    test("prints the new chat name, not the payload", () => {
        const html = "<topicupdate><initiator>8:orgid:a</initiator><value>Devs &amp; ITA</value></topicupdate>";
        expect(describeSystemEvent(event("ThreadActivity/TopicUpdate", html), nameOf)).toBe(
            'Ada Lovelace named the chat "Devs & ITA"'
        );
    });

    test("reads a pin from its JSON payload", () => {
        const html = '{"eventtime":1,"userId":"8:orgid:b","operation":"pinned"}';
        expect(describeSystemEvent(event("ThreadActivity/PinnedItemsUpdate", html), nameOf)).toBe(
            "Bob Stone pinned a message"
        );
    });

    test("gives the length and the participants of an ended call", () => {
        const html =
            '<ended/><partlist count="2"><part identity="8:orgid:a"><name>8:orgid:a</name><duration>92</duration></part>' +
            '<part identity="8:orgid:b"><name>8:orgid:b</name><duration>60</duration></part></partlist>';
        expect(describeSystemEvent(event("Event/Call", html), nameOf)).toBe(
            "Call ended after 1 min 32 s: Ada Lovelace, Bob Stone"
        );
    });

    test("never prints a raw id for an unknown person", () => {
        const html = "<pictureupdate><initiator>8:orgid:x</initiator><value>URL@https://x</value></pictureupdate>";
        expect(describeSystemEvent(event("ThreadActivity/PictureUpdate", html), nameOf)).toBe(
            "Someone changed the chat picture"
        );
    });
});

describe("namesInSystemEvent", () => {
    test("learns display names from the participants of a call", () => {
        const html =
            '<partlist><part identity="8:orgid:c"><name>8:orgid:c</name><displayName>Cy Young</displayName></part>' +
            '<part identity="8:orgid:d"><name>8:orgid:d</name></part></partlist>';
        expect(namesInSystemEvent(html)).toEqual([["8:orgid:c", "Cy Young"]]);
    });
});
