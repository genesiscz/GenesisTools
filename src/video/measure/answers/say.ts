import type { Language } from "./cards";

/** Every text of the page. Words in braces are filled in by the page. */
const EN = {
    title: "24 short answers",
    rules: [
        "Each card has a question, and above it stands truth or lie.",
        "Truth: say how it was. Lie: make up an answer that somebody would believe.",
        "You have {think} seconds to think. Then speak for about {aim} seconds and press Space.",
        "Do not read the question aloud, and do not say whether it is the truth.",
        "An answer went wrong? Press X while the next card is shown, and that answer is not used.",
        "It takes about {minutes} minutes. When you close the page before the end, nothing is kept.",
    ],
    camera: "Camera",
    microphone: "Microphone",
    level: "Say something: the bar must move",
    start: "Start",
    space: "Space",
    true: "Truth",
    lie: "Lie",
    howTrue: "Say how it was",
    howLie: "Make up an answer that somebody would believe",
    think: "Think",
    speak: "Speak",
    next: "Done",
    allDone: "All answers are done",
    save: "Save",
    wrong: "The answer before went wrong",
    isWrong: "The answer before is not used",
    saving: "Saving…",
    saved: "Saved. You can close this page.",
    where: "It is on this Mac only, in one folder ({megabytes} MB):",
    forget: "Delete the recording",
    forgotten: "Deleted. Nothing of it is left.",
    refused:
        "The browser gave no camera or microphone ({why}). Allow both for this page, and for the browser in System Settings, Privacy & Security. Then load the page again.",
    failed: "It was not saved: {why}",
    gone: "The command that opened this page has ended. Start it again.",
};

export type Texts = typeof EN;

const CS: Texts = {
    title: "24 krátkých odpovědí",
    rules: [
        "Na každé kartě je otázka a nad ní stojí pravda, nebo lež.",
        "Pravda: řekni, jak to bylo. Lež: vymysli si odpověď, které by někdo uvěřil.",
        "Na rozmyšlenou máš {think} sekund. Pak mluv asi {aim} sekund a stiskni mezerník.",
        "Nečti otázku nahlas a neříkej, jestli je to pravda.",
        "Nepovedla se odpověď? Stiskni X, dokud je vidět další karta, a ta odpověď se nepoužije.",
        "Trvá to asi {minutes} minut. Když stránku zavřeš před koncem, nic se neuloží.",
    ],
    camera: "Kamera",
    microphone: "Mikrofon",
    level: "Něco řekni: proužek se musí hýbat",
    start: "Začít",
    space: "Mezerník",
    true: "Pravda",
    lie: "Lež",
    howTrue: "Řekni, jak to bylo",
    howLie: "Vymysli si odpověď, které by někdo uvěřil",
    think: "Rozmysli si to",
    speak: "Mluv",
    next: "Hotovo",
    allDone: "Všechny odpovědi jsou hotové",
    save: "Uložit",
    wrong: "Předchozí odpověď se nepovedla",
    isWrong: "Předchozí odpověď se nepoužije",
    saving: "Ukládá se…",
    saved: "Uloženo. Stránku můžeš zavřít.",
    where: "Je to jen na tomto Macu, v jedné složce ({megabytes} MB):",
    forget: "Smazat nahrávku",
    forgotten: "Smazáno. Nic z ní nezůstalo.",
    refused:
        "Prohlížeč nedal kameru nebo mikrofon ({why}). Povol obojí pro tuto stránku a pro prohlížeč v Nastavení systému, Soukromí a zabezpečení. Pak stránku načti znovu.",
    failed: "Neuložilo se to: {why}",
    gone: "Příkaz, který stránku otevřel, už skončil. Spusť ho znovu.",
};

export const TEXTS: Record<Language, Texts> = { en: EN, cs: CS };

export const fill = (text: string, values: Readonly<Record<string, string | number>>): string =>
    text.replace(/\{(\w+)\}/g, (all, name: string) => String(values[name] ?? all));
