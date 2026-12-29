import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { openTestHome } from "../test-posting";
import { sweep } from "./kill-sweep";
import { EVENTS, type Event, type MatrixSite, MOMENTS, type Moment, outcomeOf } from "./matrix";
import { playCell, SITES } from "./matrix-cell";

/**
 * The rows of one site of the table in the README, played with the fake sites, a fake clock and one home, all in this
 * process. A kill is a run that never goes on. danger-crash.test.ts ends real processes. Each site has a test file of its
 * own, so that they run beside each other: a cell sends a whole film of the size that its site asks for.
 */
export function matrixOf(site: MatrixSite): void {
    let home: ReturnType<typeof openTestHome>;

    beforeAll(() => {
        home = openTestHome();
    });

    beforeEach(() => home.empty());

    afterAll(() => home.close());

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

    const wire = Object.keys(SITES).find((name): name is keyof typeof SITES => name === site);

    if (!wire) {
        return;
    }

    test('killed at each call to the site and to the vault, then the clock, then two clicks: never two posts, and never "it is out" when it is not', async () => {
        const ends: string[] = [];

        for (let call = 1, came = 1; came > 0; call++) {
            came = 0;

            for (const after of [false, true]) {
                home.empty();
                const { made, state, kills } = await sweep(wire, [{ call, after }]);
                came += kills;
                ends.push(`${made} ${state}`);
            }
        }

        // Killed right before the request that makes the post, nobody can know: the person is told to look.
        const asked = wire === "instagram" || wire === "x" ? ["0 unknown", "1 published"] : ["1 published"];
        expect([...new Set(ends)].sort()).toEqual(asked);
        expect(ends.length).toBeGreaterThan(30);
    }, 30_000);
}
