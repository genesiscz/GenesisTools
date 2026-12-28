import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { sweep } from "./__fixtures__/kill-sweep";
import {
    EVENTS,
    type Event,
    MATRIX_SITES,
    type MatrixSite,
    MOMENTS,
    type Moment,
    outcomeOf,
    readmeTables,
} from "./__fixtures__/matrix";
import { playCell, SITES, type WireSite } from "./__fixtures__/matrix-cell";
import { openTestHome } from "./test-posting";

// Each cell of the table in the README, played with the fake sites, a fake clock and one home, all in this process. A kill
// is a run that never goes on. danger-crash.test.ts ends real processes.

let home: ReturnType<typeof openTestHome>;

beforeAll(() => {
    home = openTestHome();
});

beforeEach(() => home.empty());

afterAll(() => home.close());

for (const site of Object.keys(MATRIX_SITES) as MatrixSite[]) {
    describe(site, () => {
        for (const moment of Object.keys(MOMENTS) as Moment[]) {
            for (const event of Object.keys(EVENTS) as Event[]) {
                const { text, made, state, says } = outcomeOf(site, moment, event);

                test(`${MOMENTS[moment]}. ${EVENTS[event]}: ${text}`, async () => {
                    const played = await playCell(site, moment, event);
                    expect(played).toEqual({ made, state, says: expect.stringMatching(says), came: true });
                });
            }
        }
    });
}

describe("killed at each call to the site and to the vault, then the clock, then two clicks", () => {
    for (const site of Object.keys(SITES) as WireSite[]) {
        test(`${site}: never two posts, and never "it is out" when it is not`, async () => {
            const ends: string[] = [];

            for (let call = 1, came = 1; came > 0; call++) {
                came = 0;

                for (const after of [false, true]) {
                    home.empty();
                    const { made, state, kills } = await sweep(site, [{ call, after }]);
                    came += kills;
                    ends.push(`${made} ${state}`);
                }
            }

            // Killed right before the request that makes the post, nobody can know: the person is told to look.
            const asked = site === "instagram" || site === "x" ? ["0 unknown", "1 published"] : ["1 published"];
            expect([...new Set(ends)].sort()).toEqual(asked);
            expect(ends.length).toBeGreaterThan(30);
        }, 30_000);
    }
});

test("the README holds these tables", () => {
    const { is, should } = readmeTables();
    expect(is).toBe(should);
});
