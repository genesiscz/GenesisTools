import { foldWord, phoneticKey } from "../terms";

/** The grammatical gender a given name shows, or `unknown` for a name both use or the table does not hold. */
export type NameGender = "female" | "male" | "unknown";
/** `call`: a form used to address somebody. `about`: a form used to speak of them. `base`: the form for both. */
export type NameUse = "call" | "about" | "base";

/** Czech and Slovak given names with the short forms people say. One row per name: `name short short ...`. */
const MALE = `adam áda|aleš|alexandr saša alex|andrej|antonín tonda toník|bohumil bohouš|bohuslav bohouš|branislav braňo
|břetislav břéťa|dalibor dalík|damian damián|daniel dan danda|david davídek|denis|dominik domča|dušan|eduard eda
|emil|erik|filip fíla fíča|františek franta fanda|gustav|hynek|igor|ivan|ivo|jakub kuba kubík|jan honza honzík jenda ján
|jaromír jarda|jaroslav jarda jára|jindřich jindra|jiří jirka jura juraj|josef pepa pepík jozef|kamil|karel karlík kája
|kryštof|ladislav láďa laco|leoš|libor|lubomír luboš|luděk|ludvík luďa|ľudovít|lukáš luky|marcel|marek mára|marián
|martin máťa|matěj máťa|matouš|matyáš|michal míša michael|mikuláš|milan|miloš|miloslav milda|miroslav mirek míra miro
|oldřich olda|oliver|oleksandr saša|ondřej ondra|otakar ota|oto ota|patrik paťa|pavel pavlík|peter peťo|petr péťa peťa
|radek|radim|radomír radek|radovan|rastislav rasťo|richard ríša|robert robo|róbert robo|robin|roman|rostislav rosťa|rudolf ruda
|samuel samo|šimon|stanislav standa stano|štefan števo|štěpán|tadeáš|tibor|tomáš tom tomík|václav vašek venca
|viktor|vilém|vít víťa|vítězslav víťa|vladimír vláďa vlado|vladislav vláďa|vlastimil vlasta|vojtěch vojta|zbyněk|zdeněk zdenda`;
const FEMALE = `adéla áďa|alena|alexandra saša|alice|alžběta běta|andrea|aneta|anežka|anna anička andula áňa anča|barbora bára
|beáta|blanka|bohdana|božena|dana danka|daniela danka|denisa|dominika|elena|eliška|ema|erika|eva evička evka|gabriela gábina
|hana hanka|helena helča|irena|iva|ivana ivča ivka|iveta|jana janka jája|jarmila|jaroslava|jindřiška|jiřina|jitka|johana
|jolana|julie|kamila|karolína kája|kateřina katka káťa kačka|klára klárka|kristýna týna kristina|lenka|libuše|linda|lucie lucka
|ludmila lída|magdaléna magda|marcela|marie maruška majka mária|markéta|marta|martina|michaela míša|milada|milena
|miroslava mirka|monika monča|naďa|natálie naty|nikola niki|olga|pavla pavlína|petra péťa peťa|radka|renata|romana
|růžena|sabina|sandra|silvie|simona simča|soňa|stanislava|šárka|štěpánka|tereza terka|vendula|vera věra věrka|veronika verča
|viktorie|vladimíra|zdeňka zdena|zlata|zuzana zuzka`;

interface GivenName {
    readonly spoken: readonly string[];
    readonly gender: NameGender;
}

function rowsOf(table: string, gender: NameGender): GivenName[] {
    return table.split("|").map((row) => ({ spoken: row.trim().split(/\s+/u), gender }));
}

const TABLE = new Map<string, GivenName[]>();
for (const row of [...rowsOf(MALE, "male"), ...rowsOf(FEMALE, "female")]) {
    for (const word of row.spoken) {
        TABLE.set(foldWord(word), [...(TABLE.get(foldWord(word)) ?? []), row]);
    }
}

export interface GivenNameFacts {
    /** The given name as the person's own name writes it. */
    readonly given: string;
    readonly gender: NameGender;
    /** The given name and the short forms people say for it. */
    readonly spoken: readonly string[];
}

/** Given names of the table that are also common surnames outside Czech and Slovak ("Jessica Martin"). Folded. */
const SURNAMES_TOO = new Set(
    "adam alex alexander daniel david dominik emil filip gustav ivan marcel marian martin michael oliver peter richard robert robin roman rudolf samuel simon tom viktor".split(
        " "
    )
);

/**
 * A word that reads as a Czech or Slovak surname: a letter that only these languages use here, or an ending such as
 * "-ák" or "-ský". Accents that French or Spanish given names have as well ("José") say nothing alone, and neither do
 * endings that English given names share ("Derek", "Becky").
 */
const CZECH_SURNAME = /[čďěľňřŕšťůýž]|(?:\p{L}{2}[aá]k|ík|sk[yaá]|[áéíóú]\p{L}*e[ck])$/iu;
/** Common Czech surnames that carry no such sign. */
const PLAIN_SURNAMES = new Set("beran holub kadlec kraus musil straka svoboda urban".split(" "));
/** The department code of a company directory, which writes the surname first: "Example Bob (QT)", not "(Guest)". */
const DIRECTORY_CODE = /\([\p{Lu}\d]{2,5}\)/u;

/** The words of a full name, without an email's domain and without a bracketed department code. */
function nameWordsOf(fullName: string): string[] {
    return fullName
        .replace(/@.*$/u, "")
        .replace(/\([^)]*\)/gu, " ")
        .split(/[\s._]+/u)
        .filter((word) => /\p{L}{2,}/u.test(word));
}

/**
 * The given name inside a full name, in either order ("Bob Example", "Example Bob (QT)", "bob.example@example.com").
 * The first word stands in when the table holds none of them. A surname can be a given name as well, so of two hits
 * the one in the first place wins.
 *
 * One hit in a later place is a given name after its surname ("Novák Jan") or a surname after a given name that the
 * table does not hold ("Jessica Martin"). For a name that is a common surname abroad, the surname-first order needs a
 * sign: a first word that reads as a Czech surname, a comma after it, or a department code in brackets. Without one
 * the first word is the given name, and its gender is unknown rather than wrong.
 */
export function givenNameOf(fullName: string): GivenNameFacts | undefined {
    const words = nameWordsOf(fullName);
    const first = words[0];
    const hit = words.find((word) => TABLE.has(foldWord(word)));
    const surnameFirst =
        first !== undefined &&
        (first.endsWith(",") ||
            CZECH_SURNAME.test(first) ||
            PLAIN_SURNAMES.has(foldWord(first)) ||
            DIRECTORY_CODE.test(fullName));
    const given = hit && (hit === first || surnameFirst || !SURNAMES_TOO.has(foldWord(hit))) ? hit : first;
    if (!given) {
        return undefined;
    }

    const rows = TABLE.get(foldWord(given)) ?? [];
    const genders = new Set(rows.map((row) => row.gender));
    return {
        given,
        gender: genders.size === 1 ? [...genders][0]! : "unknown",
        spoken: [...new Set([given.toLowerCase(), ...rows.flatMap((row) => row.spoken)])],
    };
}

/** The gender a full name shows: the given name first, then a Czech or Slovak surname of a woman ("-ová", "-ská"). */
export function nameGender(fullName: string): NameGender {
    const gender = givenNameOf(fullName)?.gender ?? "unknown";
    if (gender !== "unknown") {
        return gender;
    }

    // Without its accent "-ova" also ends short surnames of men ("Sova"), so it needs a longer word before it.
    return /(?<!\p{L})(?:\p{L}+(?:ová|ská|cká)|\p{L}{3,}ova)(?!\p{L})/iu.test(nameWordsOf(fullName).join(" "))
        ? "female"
        : "unknown";
}

const SOFT = /[cčďjňřšťž]$/u;

/** The spoken stem before a case ending: "Pavel" is "Pavl-", "Marek" is "Mark-", "Zdeněk" is "Zdeňk-". */
function stemsOf(name: string): string[] {
    const mobile = /^(.{2,})[eě](l|k)$/u.exec(name);
    if (mobile && /(?:[ae]vel|arel|[^aeiouy][eě]k)$/u.test(name)) {
        return [mobile[1]! + mobile[2]!];
    }

    return [name];
}

/** The case forms of one spoken name, each with its use. The forms are for listening, so rare ones are left out. */
export function nameForms(name: string): Map<string, NameUse> {
    const lower = name.toLowerCase();
    const forms = new Map<string, NameUse>();
    const add = (use: NameUse, list: string[]) => {
        for (const form of list) {
            if (!forms.has(form)) {
                forms.set(form, use);
            }
        }
    };
    add("base", [lower]);

    if (/[aá]$/u.test(lower)) {
        const stem = lower.slice(0, -1);
        add("call", [`${stem}o`]);
        // After a hard consonant the case ending is "ě" or "e", so "-i" there is the short form people call with ("Evi").
        add(SOFT.test(stem) ? "about" : "call", [`${stem}i`]);
        add("about", [`${stem}u`, `${stem}y`, `${stem}ou`, `${stem}ovi`, `${stem}ě`, `${stem}e`]);
        return forms;
    }

    if (/(?:ie|e)$/u.test(lower)) {
        add("about", [`${lower.slice(0, -1)}i`, `${lower.slice(0, -1)}í`]);
        return forms;
    }

    if (/í$/u.test(lower)) {
        add("about", [`${lower}ho`, `${lower}mu`, `${lower}m`]);
        return forms;
    }

    if (/[oiy]$/u.test(lower)) {
        add("about", [`${lower.slice(0, -1)}ovi`, `${lower.slice(0, -1)}a`, `${lower.slice(0, -1)}em`]);
        return forms;
    }

    for (const stem of stemsOf(lower)) {
        const call = SOFT.test(stem) ? "i" : /(?:[kgh]|ch)$/u.test(stem) ? "u" : "e";
        add("call", [stem + call, ...(/[^aeiouyáéíóúůý]r$/u.test(stem) ? [`${stem.slice(0, -1)}ře`] : [])]);
        add("about", [`${stem}a`, `${stem}ovi`, `${stem}em`, `${stem}u`, `${stem}e`, `${stem}i`]);
    }

    return forms;
}

/** Common words that sound like a name form at the start of a sentence: "Ano" is not Anna, "Máte" is not Matěj. */
const NOT_NAMES = new Set(["ano", "ani", "máte", "mate", "dané", "dane", "víte"]);

interface HeldForm {
    readonly bearer: number;
    readonly form: string;
    readonly use: NameUse;
}

export interface HeardName {
    /** The index of the word in the text. */
    readonly at: number;
    readonly word: string;
    readonly use: NameUse;
    /** The positions of `names` that this word can mean. */
    readonly bearers: readonly number[];
}

/** Finds the given names of a list of people in recognised speech, by sound and through the Czech cases. */
export class NameListener {
    private readonly keys = new Map<string, HeldForm[]>();

    constructor(names: readonly string[]) {
        for (const [bearer, name] of names.entries()) {
            for (const spoken of givenNameOf(name)?.spoken ?? []) {
                for (const [form, use] of nameForms(spoken)) {
                    const key = phoneticKey(form);
                    if (key.length >= 3 && !NOT_NAMES.has(form)) {
                        this.keys.set(key, [...(this.keys.get(key) ?? []), { bearer, form, use }]);
                    }
                }
            }
        }
    }

    /** Recognised speech writes a name with a capital, so a lower-case word is never one. */
    hear(text: string): HeardName[] {
        return [...text.matchAll(/\p{L}+/gu)].flatMap((match) => {
            const word = match[0];
            const lower = word.toLowerCase();
            const sounds = /^\p{Lu}\p{Ll}/u.test(word) && !NOT_NAMES.has(lower) ? this.keys.get(phoneticKey(word)) : [];
            // One sound can stand for two case forms ("Honza", "Honzou"); the spelling decides when it fits one.
            const spelled = sounds?.filter((one) => foldWord(one.form) === foldWord(lower)) ?? [];
            const held = spelled.length > 0 ? spelled : (sounds ?? []);
            const use = (["call", "base", "about"] as const).find((kind) => held.some((one) => one.use === kind));
            return use ? [{ at: match.index, word, use, bearers: [...new Set(held.map((one) => one.bearer))] }] : [];
        });
    }
}
