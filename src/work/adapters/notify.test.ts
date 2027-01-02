import { expect, test } from "bun:test";
import { bannerActions } from "./notify";

const NOON = new Date(2026, 11, 31, 12, 0);

test("the banner of an item opens its source and puts the item away until the next morning, with the day in the label", () => {
    const link = "https://example.com/acme/web/issues/7";
    expect(bannerActions({ item: "w_abc12345", source: { label: "GitHub", link } }, NOON)).toEqual([
        { id: "open-source", title: "Open in GitHub", open: link },
        {
            id: "snooze",
            title: "Snooze until Fri 1 Jan, 09:00",
            execute: "'tools' 'work' 'snooze' 'w_abc12345' '--until' '2027-01-01T09:00' '--store' 'local'",
        },
    ]);
    expect(bannerActions({ item: "w_abc12345" }, NOON).map((action) => action.id)).toEqual(["snooze"]);
});
