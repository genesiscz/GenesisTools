import { describe, expect, test } from "bun:test";
import { usualAndSpread } from "@genesiscz/utils/stats/robust";
import { byChance, standsOut } from "./chance";
import { SCIENCE_IDS, sayEvidence, scienceOf, sourcesOf } from "./science";

describe("the cards", () => {
    test("each one is whole and every source of it is known", () => {
        for (const id of SCIENCE_IDS) {
            const card = scienceOf(id);
            expect(sourcesOf(card).length).toBeGreaterThan(0);
            expect(card.lie === null || card.cites.some(({ source }) => source === card.lie?.source)).toBe(true);
            expect(card.lie?.low ?? -9).toBeLessThanOrEqual(card.lie?.value ?? 0);
            expect(card.lie?.high ?? 9).toBeGreaterThanOrEqual(card.lie?.value ?? 0);
        }
    });

    test("the evidence is said with its size", () => {
        expect(sayEvidence(scienceOf("gaze-away"))).toBe(
            "lies and truths do not differ in it (effect size d = 0.03, from -0.11 to 0.16, 6 studies)"
        );
        expect(sayEvidence(scienceOf("pitch"))).toBe(
            "a small difference between lies and truths over many people, which says nothing about one person (effect size d = 0.21, from 0.08 to 0.34, 12 studies)"
        );
        expect(sayEvidence(scienceOf("free-fall"))).toBe("the evidence is good");
    });
});

describe("what chance gives by itself", () => {
    test("agrees with windows of pure noise", () => {
        let state = 7;
        const even = () => {
            state = (state * 48271) % 2147483647;
            return state / 2147483647;
        };
        const noise = () => Math.sqrt(-2 * Math.log(even())) * Math.cos(2 * Math.PI * even());

        for (const runs of [20, 40]) {
            const tries = 20_000;
            let far = 0;

            for (let i = 0; i < tries; i++) {
                const { usual, spread } = usualAndSpread(Array.from({ length: runs }, noise));
                far += Math.abs(noise() - usual) / spread >= 3.5 ? 1 : 0;
            }

            const said = byChance({ robustZ: 3.5, runs, windows: tries });
            expect(said / far).toBeGreaterThan(0.75);
            expect(said / far).toBeLessThan(1.35);
        }
    });

    test("so the same distance is worth a look among 20 windows and nothing among 400", () => {
        expect(standsOut({ robustZ: 4, runs: 40, windows: 20 })).toBe(true);
        expect(standsOut({ robustZ: 4, runs: 40, windows: 400 })).toBe(false);
        expect(standsOut({ robustZ: -6, runs: 60, windows: 400 })).toBe(true);
    });
});
