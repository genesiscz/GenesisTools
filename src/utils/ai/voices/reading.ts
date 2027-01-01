import type { OwnVoiceLanguage } from "./schemas";

/** What a person reads while a voice is recorded, for the terminal and the window. */

export const LANGUAGE_NAMES: Readonly<Record<OwnVoiceLanguage, string>> = { cs: "Czech", sk: "Slovak", en: "English" };

/** About half a minute of speech, for a person who does not know what to say. */
export const READ_THIS: Readonly<Record<OwnVoiceLanguage, readonly string[]>> = {
    cs: [
        "Dneska se podíváme na jednu věc, která zní úplně špatně, ale je to pravda.",
        "Mrak, který vidíš nad hlavou, váží zhruba pět set tun.",
        "To je asi jako sto slonů. A přesto nespadne. Jak je to možné?",
        "Kapky jsou tak malé, že je vzduch skoro unese.",
        "Padají pomaleji, než ty jdeš po schodech.",
        "Napiš mi do komentářů, jestli bys to uhodl.",
    ],
    sk: [
        "Dnes sa pozrieme na jednu vec, ktorá znie úplne zle, ale je to pravda.",
        "Mrak, ktorý vidíš nad hlavou, váži zhruba päťsto ton.",
        "To je asi ako sto slonov. A predsa nespadne. Ako je to možné?",
        "Kvapky sú také malé, že ich vzduch takmer unesie.",
        "Padajú pomalšie, než ty ideš po schodoch.",
        "Napíš mi do komentárov, či by si to uhádol.",
    ],
    en: [
        "Today we look at one thing that sounds completely wrong, and still it is true.",
        "The cloud above your head weighs about five hundred tonnes.",
        "That is about a hundred elephants. And it does not fall. How can that be?",
        "The drops are so small that the air almost carries them.",
        "They fall more slowly than you walk down the stairs.",
        "Tell me in the comments if you would have guessed it.",
    ],
};

/** What a learned voice says when nobody typed a sentence. */
export const SAMPLES: Readonly<Record<OwnVoiceLanguage, string>> = {
    cs: "Ahoj, takhle zní můj hlas, když ho mluví počítač.",
    sk: "Ahoj, takto znie môj hlas, keď ho hovorí počítač.",
    en: "Hello, this is how my voice sounds when a computer speaks with it.",
};

/** The recorder keeps no more, and the driver of this Mac takes no more. */
export const AT_MOST_SEC = 30;
export const LONG_ENOUGH_SEC = 20;
