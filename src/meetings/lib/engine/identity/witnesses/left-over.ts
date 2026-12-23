import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { muted } from "./muted";
import { notHere } from "./not-here";
import type { VoiceWitness } from "./types";

/**
 * Every lasting voice of the call has a name but one, and one person of the call has no voice. Who was muted or away
 * while the voice spoke is not that person. It needs a list of who was there.
 */
export const leftOver: VoiceWitness = {
    testify(facts) {
        const { voices, named, people, room = [], marks, stays = [], personOf } = facts;
        const calls = voices.filter((voice) => voice.seat === "call" && voice.lasting);
        const [open, ...others] = calls.filter((voice) => !named.has(voice.voice));
        if (
            !open ||
            others.length > 0 ||
            calls.length < 2 ||
            (people.from !== "seats" && people.from !== "attendance")
        ) {
            return [];
        }

        const out = [...muted.testify(facts), ...notHere.testify(facts)].filter((said) => said.voice === open.voice);
        const self = people.people.find((person) => person.self)?.name;
        const taken = [self, ...named.values(), ...room, ...out.map((said) => said.person)];
        // The seats can miss somebody, so everybody that the call showed counts too.
        const shown = new Set([
            ...marks.flatMap(({ speaking, muted: silent = [] }) => [...speaking, ...silent]),
            ...stays.map((stay) => stay.name),
        ]);
        const seen = [
            ...people.people.map((person) => person.name),
            ...[...shown].flatMap((name) => personOf(name) ?? []),
        ];
        const left = seen.filter(
            (name, at) =>
                seen.findIndex((other) => sameName(other, name)) === at &&
                !taken.some((other) => other !== undefined && sameName(other, name))
        );
        return left.length === 1 ? [{ voice: open.voice, person: left[0]!, says: "is", seconds: open.seconds }] : [];
    },
};
