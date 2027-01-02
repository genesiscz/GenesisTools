import { describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { searchPictures } from ".";
import { nasa } from "./nasa";
import { openverse } from "./openverse";

const LICENCES = ["public-domain", "cc0", "cc-by", "own"];
const json = (value: unknown, status = 200) => new Response(SafeJSON.stringify(value), { status });

const openverseAnswer = {
    results: [
        {
            title: "A reef",
            creator: "Alice Example",
            url: "https://example.org/reef.jpg",
            thumbnail: "https://example.org/reef-small.jpg",
            foreign_landing_url: "https://example.org/photo/1",
            license: "by",
            license_version: "2.0",
        },
        { title: "Shared alike", creator: "Bob", url: "u2", foreign_landing_url: "p2", license: "by-sa" },
        { title: "Nameless", url: "u3", foreign_landing_url: "p3", license: "by" },
        { title: "Free", url: "u4", foreign_landing_url: "p4", license: "cc0", license_version: "1.0" },
    ],
};

const nasaItem = (id: string, who: string | null) => ({
    data: [{ nasa_id: id, title: "Belize reef", secondary_creator: who, center: "JPL" }],
    links: [
        { href: `https://example.org/${id}~orig.jpg`, render: "image" },
        { href: `https://example.org/${id}~large.jpg`, render: "image" },
        { href: `https://example.org/${id}~thumb.jpg`, render: "image" },
    ],
});

const fake = (routes: Record<string, () => Response | Promise<Response>>) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const route = Object.entries(routes).find(([host]) => url.includes(host));

        if (!route) {
            throw new Error(`no route for ${url}`);
        }

        expect(new Headers(init?.headers).get("user-agent")).toBe("GenesisTools");
        return route[1]();
    }) as typeof fetch;

describe("free archives of pictures", () => {
    test("each archive answers its pictures with their licence and the file that is large enough", async () => {
        const answer = await searchPictures({
            words: "coral reef",
            licences: LICENCES,
            fetch: fake({
                "openverse.org": () => json(openverseAnswer),
                "images-api.nasa.gov": () =>
                    json({ collection: { items: [nasaItem("PIA1", "NASA"), nasaItem("PIA2", "ESA/Alice")] } }),
            }),
            archives: [openverse, nasa],
        });

        expect(answer.pictures.map(({ archive, licence, author }) => [archive, licence, author])).toEqual([
            ["Openverse", "cc-by", "Alice Example"],
            ["Openverse", "cc0", null],
            ["NASA", "public-domain", "NASA"],
        ]);
        expect(answer.pictures[2]).toMatchObject({
            from: "https://example.org/PIA1~large.jpg",
            thumbnail: "https://example.org/PIA1~thumb.jpg",
            page: "https://images.nasa.gov/details/PIA1",
        });
        // Share alike, CC BY without a name, and a partner's picture.
        expect(answer.leftOut).toBe(3);
        expect(answer.failed).toEqual([]);
    });

    test("a copyright that only the text of a NASA picture names keeps it from being free", async () => {
        const item = nasaItem("ARC1", null);
        const described = { ...item, data: [{ ...item.data[0], description: "Artwork - copyright Bob Example 1977" }] };
        const answer = await searchPictures({
            words: "planet",
            licences: LICENCES,
            fetch: fake({ "images-api.nasa.gov": () => json({ collection: { items: [described] } }) }),
            archives: [nasa],
        });

        expect([answer.pictures, answer.leftOut]).toEqual([[], 1]);
    });

    test("an archive that does not answer is named and the other still answers", async () => {
        const answer = await searchPictures({
            words: "volcano",
            licences: ["cc0"],
            fetch: fake({
                "openverse.org": () => json({}, 429),
                "images-api.nasa.gov": () => json({ collection: { items: [nasaItem("PIA1", "NASA")] } }),
            }),
        });

        expect(answer).toMatchObject({
            pictures: [],
            leftOut: 1,
            failed: ["Openverse takes no more searches for now. Try again later."],
        });
    });

    test("an archive that never answers is given up after its deadline", async () => {
        const never = ((_: unknown, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            })) as typeof fetch;
        const answer = await searchPictures({
            words: "volcano",
            licences: LICENCES,
            fetch: never,
            archives: [nasa],
            deadlineMs: 20,
        });

        expect(answer.failed).toEqual(["NASA did not answer in time."]);
    });
});
