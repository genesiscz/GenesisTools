import { CZECH_SLOVAK_FOLD } from "@app/bazar/lib/profiles/text";
import type { FlagRule, FoldRule, LadderTier, ProductProfile } from "@app/bazar/lib/profiles/types";

export const PS5_CLASSES = [
    "ps5_pro",
    "ps5_slim",
    "ps5_original",
    "ps5_unknown",
    "accessory_or_game",
    "not_a_console",
    "wanted_or_rental",
] as const;
export type Ps5Class = (typeof PS5_CLASSES)[number];

function words(list: readonly string[]): string {
    return list.join("|");
}

/** Nouns that make a listing an accessory or a game when they head the title. Folded spellings. */
const ACCESSORY_NOUNS = words([
    "ovladac\\w*",
    "dualsense\\w*",
    "dualshock\\w*",
    "gamepad\\w*",
    "controller\\w*",
    "stojan\\w*",
    "kryt\\w*",
    "skin\\w*",
    "nalepk\\w*",
    "ventilator\\w*",
    "chladic\\w*",
    "chlazeni",
    "headset\\w*",
    "sluchat\\w*",
    "pulse",
    "kamer\\w*",
    "camera",
    "psvr\\d?",
    "vr\\d?",
    "realit\\w*",
    "portal",
    "kabel\\w*",
    "nabijec\\w*",
    "dokovaci",
    "hra",
    "hry",
    "hru",
    "her",
    "steelbook",
    "kod",
    "kredit",
    "psn",
    "ssd",
    "krabic\\w*",
    "volant\\w*",
    "pedal\\w*",
    "obal\\w*",
    "task[ay]",
    "drzak\\w*",
    "pouzdr\\w*",
    "adapter\\w*",
    "baterk\\w*",
    "disc drive",
    "dis[ck]",
    "folie",
    "filtr\\w*",
]);

/** Nouns that signal an accessory even immediately after the console name; bare `disk` and `mechanika` are excluded. */
const ACCESSORY_NOUNS_AFTER_CONSOLE = words([
    "blu-ray mechanik[au]",
    "ovladac\\w*",
    "dualsense\\w*",
    "gamepad\\w*",
    "controller\\w*",
    "stojan\\w*",
    "kryt\\w*",
    "skin\\w*",
    "headset\\w*",
    "sluchat\\w*",
    "pulse",
    "kamer\\w*",
    "camera",
    "psvr\\d?",
    "vr\\d?",
    "portal",
    "hra",
    "hry",
    "hru",
    "steelbook",
    "volant\\w*",
]);

/** Words that say the listing is the console itself. */
const CONSOLE_MARKERS = [
    "\\bps5[\\s,/-]*(?:pro|slim|fat|digi\\w*|dis[ck]\\w*|blu-ray|mechanik\\w*)\\b",
    "\\bslim\\b",
    "\\bdigi\\w*",
    "\\bmechanik\\w*",
    "\\bblu-ray\\b",
    "\\b\\d+(?:[.,]\\d+)?\\s?(?:tb|gb)\\b",
    "\\bkonzol\\w*",
    "\\bconsole\\b",
    "\\bfat\\b",
    "\\bcfi-",
    "\\bgenerace\\b",
].join("|");

/** Words a console ad uses around the console name. Any other word there suggests a game or an accessory. */
const NEUTRAL_WORDS = words([
    "ps5",
    "playstation",
    "sony",
    "prodam",
    "prodavam",
    "prodej",
    "nabizim",
    "vymenim",
    "nov[aeyo]\\w*",
    "zabalen\\w*",
    "nerozbalen\\w*",
    "nepouzit\\w*",
    "pouzit\\w*",
    "malo",
    "jen",
    "herni",
    "konzol\\w*",
    "console",
    "prenecham",
    "vyzvednuti",
    "zamluveno",
    "rezervovano",
    "rezervac\\w*",
    "prodano",
    "top",
    "super",
    "krasn\\w*",
    "pekn\\w*",
    "vyprodej",
    "nabidka",
    "rychle",
    "vyhodne",
    "uplne",
    "temer",
    "perfektni",
    "idealni",
    "stav\\w*",
    "jako",
    "plne",
    "funkcni",
    "nefunkcni",
    "zachoval\\w*",
    "zanovni",
    "original\\w*",
    "orig",
    "komplet\\w*",
    "baleni",
    "set",
    "zaruk\\w*",
    "zaruce",
    "cz",
    "distribuce",
    "limited",
    "editio\\w*",
    "edice",
    "anniversary",
    "th",
    "fw",
    "firmware",
    "jailbreak",
    "verze",
    "model",
    "sleva",
    "levne",
    "akce",
    "specha",
    "praha",
    "brno",
    "ostrava",
    "osobni",
    "predani",
    "mesic\\w*",
    "rok\\w*",
    "let",
    "darek",
    "vhodne",
    "vanoce",
    "cena",
    "dohodou",
    "cern\\w*",
    "bil[aeyi]",
    "white",
    "black",
    "ps",
    "ve",
    "se",
    "na",
    "za",
    "do",
    "od",
    "po",
    "pro",
    "bez",
    "nebo",
    "atd",
    "slim",
    "digital\\w*",
    "sdileni",
    "uctu",
    "ucet",
    "tb",
    "gb",
    "cfi",
]);

const UNKNOWN_WORD = `(?!(?:${NEUTRAL_WORDS})\\b)[a-z][a-z0-9']+`;
const BEFORE_CONSOLE = "(?:(?!\\bps5)[\\s\\S])*?";
/** A number is one whole token (never split in two), so repeating the token cannot backtrack through partitions. */
const NEUTRAL_TOKEN = `(?:\\b(?:${NEUTRAL_WORDS})\\b|\\d[a-z0-9.]*(?![a-z0-9.]))[\\W_]*`;
/** At most one unknown word before "ps5 pro" or "ps5 slim" still reads as a console ad: "Výprodej PS5 Pro". */
const CONSOLE_AFTER_ONE_WORD = `^[\\W_]*(?:${NEUTRAL_TOKEN})*(?:[a-z][a-z0-9']*[\\W_]*)?(?:${NEUTRAL_TOKEN})*ps5[\\s,/-]*(?:pro|slim)\\b`;
/** Words that mark a game listing even when it names the console: "Ninja Gaiden 4, 4K 60FPS HDR, PS5 PRO". */
const GAME_MARKERS = "steelbook|hdr|\\d+fps|4k|enhanced|dlc|titulky";
/**
 * The game rule yields to a Pro name, a Pro CFI code or a console word, so a real Pro is never lost to an odd word
 * before it ("Sony výprodej PS5 Pro"). An explicit accessory noun or game marker keeps the game rule.
 */
const CONSOLE_NAMED_WITHOUT_ACCESSORY = `^(?![\\s\\S]*\\b(?:${ACCESSORY_NOUNS}|${GAME_MARKERS})\\b)[\\s\\S]*(?:\\bps5[\\s,/-]*pro\\b|\\bcfi-7[01x][0-9x]{2}(?![0-9])|\\bkonzol\\w*|\\bconsole\\b)`;

const PS5_FOLD: readonly FoldRule[] = [
    ...CZECH_SLOVAK_FOLD,
    { pattern: /[®™]/g, replace: "" },
    { pattern: /\bplay ?sta\w{0,3}ion\b/g, replace: "playstation" },
    { pattern: /\bblue? ?-?ray\b/g, replace: "blu-ray" },
    { pattern: /\bps ?5 ?pro\b/g, replace: "ps5 pro" },
    { pattern: /\bp ?s ?-? ?([1-5])\b/g, replace: "ps$1" },
    { pattern: /\bplaystation ?(?:ps)?([1-5])\b/g, replace: "ps$1" },
    { pattern: /\bplaystation ?\/ ?ps5\b/g, replace: "ps5" },
    { pattern: /\bps4 ?(?:a|\/|,|&|\+) ?5\b/g, replace: "ps4 a ps5" },
    { pattern: /\bcfi ?-? ?(?=[0-9x]{4})/g, replace: "cfi-" },
];

const PS5_TIERS: readonly LadderTier<Ps5Class>[] = [
    {
        id: "intent",
        fields: ["title"],
        effect: "decide",
        rules: [
            {
                id: "intent.wanted",
                pattern: /^\W*(?<q>koupim|shanim|poptavam|vykoupim|vykup|hledam)\b/,
                means: "wanted_or_rental",
                confidence: 0.95,
                negatable: false,
            },
            {
                id: "intent.rental",
                pattern: /\b(?<q>pronajem|pronajmu|zapujcim|pujcovna|pouze vymena)\b/,
                means: "wanted_or_rental",
                confidence: 0.95,
                negatable: false,
            },
            {
                id: "intent.swap_for_console",
                pattern: /^(?:(?!\bps5)[\s\S])*\b(?<q>za ps5)\b/,
                means: "wanted_or_rental",
                confidence: 0.8,
                negatable: false,
            },
        ],
    },
    {
        id: "subject",
        fields: ["title"],
        effect: "decide",
        rules: [
            {
                id: "subject.other_product",
                pattern: /\b(?<q>xbox|switch|nintendo|steam deck|ps[1-4]|playstation portal|playstation vita|psp)\b/,
                unless: /\bps5\b/,
                means: "not_a_console",
                confidence: 0.9,
                negatable: false,
            },
            {
                id: "subject.no_console_word",
                pattern: /^(?![\s\S]*\bps5)[\s\S]+$/,
                unless: /\b(?:(?:dualsense|vr2|psvr ?2)\b|cfi-[127][0-2x][0-9x]{2}(?![0-9]))/,
                means: "not_a_console",
                confidence: 0.9,
                negatable: false,
            },
            {
                id: "subject.service",
                pattern: /\b(?<q>oprava|servis|upgrade|drift\w*)\b/,
                unless: new RegExp(CONSOLE_MARKERS),
                means: "not_a_console",
                confidence: 0.8,
                negatable: false,
            },
            {
                id: "subject.except_console",
                pattern: /\b(?<q>krome? ps5)\b/,
                means: "not_a_console",
                confidence: 0.8,
                negatable: false,
            },
        ],
    },
    {
        id: "accessory",
        fields: ["title"],
        effect: "decide",
        rules: [
            {
                id: "accessory.noun_before_console",
                pattern: new RegExp(
                    `^${BEFORE_CONSOLE}\\b(?<q>${ACCESSORY_NOUNS}|mechanik\\w*)\\b${BEFORE_CONSOLE}\\bps5`
                ),
                // The console named before the accessory ("Konzole PS5 Pro + 2 ovladače"), or joined to it as part of a
                // bundle ("2 ovladače + konzole PS5 Pro"). "Ovladač pro konzoli PS5" stays an accessory.
                unless: new RegExp(
                    `\\b(?:konzol\\w*|console)\\b[\\s\\S]*\\b(?:${ACCESSORY_NOUNS})\\b|(?:[+&,]|\\b(?:a|s|plus)\\b)\\s*(?:herni\\s+)?(?:konzol\\w*|console)\\b`
                ),
                means: "accessory_or_game",
                confidence: 0.9,
                negatable: false,
            },
            {
                id: "accessory.noun_after_console",
                pattern: new RegExp(
                    `\\bps5(?:[\\s,/()-]*(?:ps5|sony|playstation))*[\\s,/()-]+(?<q>${ACCESSORY_NOUNS_AFTER_CONSOLE})\\b`
                ),
                unless: /\bkonzol\w*|\bconsole\b/,
                means: "accessory_or_game",
                confidence: 0.9,
                negatable: false,
            },
            {
                id: "accessory.noun_without_console_marker",
                pattern: new RegExp(`\\b(?<q>${ACCESSORY_NOUNS})\\b`),
                unless: new RegExp(CONSOLE_MARKERS),
                means: "accessory_or_game",
                confidence: 0.8,
                negatable: false,
            },
            {
                id: "accessory.title_before_console",
                pattern: new RegExp(`^${BEFORE_CONSOLE}\\b(?<q>${UNKNOWN_WORD})\\b${BEFORE_CONSOLE}\\bps5`),
                unless: new RegExp(
                    `${CONSOLE_AFTER_ONE_WORD}|${CONSOLE_NAMED_WITHOUT_ACCESSORY}|\\bps5[\\s,/-]*(?:pro|slim)\\b[\\s,]*\\d\\s?tb\\b`
                ),
                means: "accessory_or_game",
                confidence: 0.8,
                negatable: false,
            },
            {
                id: "accessory.title_after_console",
                pattern: new RegExp(`\\bps5\\b[\\s\\S]*?\\b(?<q>${UNKNOWN_WORD})\\b`),
                unless: new RegExp(CONSOLE_MARKERS),
                means: "accessory_or_game",
                confidence: 0.6,
                negatable: false,
            },
        ],
    },
    {
        id: "model",
        fields: ["title", "description", "attributes"],
        effect: "decide",
        rules: [
            {
                id: "model.cfi_pro",
                pattern: /\b(?<q>(?:cfi-|model )7[01x][0-9x]{2})(?![0-9])/,
                means: "ps5_pro",
                confidence: 0.99,
                negatable: true,
            },
            {
                id: "model.cfi_slim",
                pattern: /\b(?<q>cfi-2[01x][0-9x]{2})(?![0-9])/,
                means: "ps5_slim",
                confidence: 0.99,
                negatable: true,
            },
            {
                id: "model.cfi_original",
                pattern: /\b(?<q>cfi-1[0-2x][0-9x]{2})(?![0-9])/,
                means: "ps5_original",
                confidence: 0.99,
                negatable: true,
            },
        ],
    },
    {
        id: "name",
        fields: ["title", "description"],
        effect: "decide",
        rules: [
            {
                id: "name.pro",
                // "Přešel jsem na PS5 Pro": the seller moved up to a Pro and sells the older console. Only that mention
                // is skipped, so "Prodám PS5 Pro. Přešel jsem na PS5 Pro loni." still names the Pro it sells.
                pattern:
                    /(?<!\b(?:presel|preshel|prechazim|upgradoval|upgrade|podarilo se mi (?:zakoupit|koupit|sehnat))(?:\s+(?:jsem|sem|se mi|si))*(?:\s+(?:na|novou|nove))?\s+)\b(?<q>ps5[\s,/-]*pro)\b/,
                means: "ps5_pro",
                confidence: 0.9,
                negatable: true,
            },
            {
                id: "name.pro_in_variant_list",
                pattern: /\b(?<q>(?:slim|fat)\s*[/,]\s*pro|pro\s*[/,]\s*(?:slim|fat))\b/,
                means: "ps5_pro",
                confidence: 0.9,
                negatable: true,
            },
            {
                id: "name.slim",
                pattern: /\b(?<q>slim)\b/,
                means: "ps5_slim",
                confidence: 0.9,
                negatable: true,
            },
            {
                id: "name.second_generation",
                pattern: /\b(?<q>2\.?\s?generace)\b/,
                means: "ps5_slim",
                confidence: 0.8,
                negatable: true,
            },
            {
                id: "name.original",
                pattern: /\b(?<q>fat|prvni generace|1\.?\s?generace)\b/,
                means: "ps5_original",
                confidence: 0.9,
                negatable: true,
            },
        ],
    },
    {
        id: "storage",
        fields: ["title", "description"],
        effect: "likely",
        rules: [
            {
                id: "storage.2tb",
                pattern: /\b(?<q>2\s?tb)\b/,
                // A named extra SSD ("+ WD Black SN850P 2TB") is an upgrade, not a Pro.
                unless: /\b(?:ssd|nvme|m\.?2|sn ?\d{3}|wd black|samsung|kingston|crucial|navic|externi)\b/,
                means: "ps5_pro",
                confidence: 0.7,
                negatable: true,
            },
            {
                id: "storage.1tb",
                pattern: /\b(?<q>1\s?tb|1000\s?gb|848(?:[.,]0)?\s?gb)\b/,
                means: "ps5_slim",
                confidence: 0.6,
                negatable: true,
            },
            {
                id: "storage.825gb",
                pattern: /\b(?<q>825\s?gb)\b/,
                means: "ps5_original",
                confidence: 0.7,
                negatable: true,
            },
        ],
    },
    {
        id: "fallback",
        fields: ["title"],
        effect: "decide",
        rules: [
            {
                id: "fallback.console_word",
                pattern: /\b(?<q>ps5)\b/,
                means: "ps5_unknown",
                confidence: 0.3,
                negatable: false,
            },
        ],
    },
];

/** "bez mechaniky", "bez optické mechaniky": the title says the drive is missing. */
const NO_DRIVE = "(?<!\\bbez (?:(?:optick\\w*|diskov\\w*|blu-ray|externi\\w*) )?)";
const DRIVE = `${NO_DRIVE}\\b(?:s mechanikou|mechanik\\w*|blu-ray|disc drive|disk drive)\\b`;

const PS5_FLAGS: readonly FlagRule[] = [
    { id: "digital", pattern: /\bdigi\w*/, fields: ["title"] },
    {
        id: "disc",
        pattern: new RegExp(`${DRIVE}|${NO_DRIVE}\\bdis[ck](?: edition| verze)?\\b|${NO_DRIVE}\\bdiskov\\w*`),
        fields: ["title"],
    },
    {
        id: "bundle",
        pattern:
            /\b(?:\d\s?x\s?(?:ovladac\w*|dualsense\w*|gamepad\w*)|(?:2|3|4|dva|dve|dvou|tri)\s(?:ovladac\w*|dualsense\w*)|hr[ayu]|her|hrou|hrami|vr\s?2|psvr\s?2?|portal|sluchat\w*|headset|pulse|nabijeci stanic\w*|dokovaci|dok\. stanic\w*|dualsense edge|gta\s?(?:6|vi))\b/,
        fields: ["title"],
    },
    { id: "drive_added", pattern: new RegExp(`\\bps5[\\s,/-]*pro\\b[\\s\\S]*?${DRIVE}`), fields: ["title"] },
    {
        id: "storage_upgrade",
        pattern: /\bps5[\s,/-]*pro\b[\s\S]*\b[48]\s?tb\b|\bslim\b[\s\S]*\b[248]\s?tb\b/,
        fields: ["title"],
    },
    { id: "reserved_in_title", pattern: /\b(?:rezervovano|zamluveno|rezervace)\b/, fields: ["title"] },
    { id: "sold_in_title", pattern: /\bprodano\b/, fields: ["title"] },
    { id: "account_share", pattern: /\bsdilen[iy]\s+uct\w*|\bucet\b/, fields: ["title"] },
    {
        // "Na prodejně doplatíte 28 746 Kč": the listed price is a reservation deposit, not the price.
        id: "deposit_price",
        pattern: /\b(?:doplatit\w*|doplatite|doplati|zaloh[auy]|rezervacni poplatek)\b/,
        fields: ["title", "description"],
    },
    { id: "broken", pattern: /\b(?:nefunkcni|na (?:nahradni )?dily|vadn[aey]|rozbit\w*)\b/, fields: ["title"] },
    {
        // "PS5 Pro kryt" may be a cover for a Pro, not a Pro: the class stays (recall first), the agent decides.
        id: "accessory_word",
        pattern:
            /\bps5[\s/-]*pro\s+(?:kryt\w*|stojan\w*|skin\w*|obal\w*|drzak\w*|ventilator\w*|chlazeni|kabel\w*|nabijec\w*|task\w*|pouzdr\w*|mechanik\w*|ovladac\w*|samolep\w*|folie)\b/,
        fields: ["title"],
    },
];

export const ps5Profile: ProductProfile<Ps5Class> = {
    id: "ps5",
    version: 8,
    classes: PS5_CLASSES,
    targets: ["ps5_pro"],
    unknownClass: "ps5_unknown",
    fold: PS5_FOLD,
    tiers: PS5_TIERS,
    flags: PS5_FLAGS,
    skuMap: {
        SONPS5PRO: "ps5_pro",
        PS711000050719: "ps5_pro",
        PS711000046527: "ps5_pro",
    },
    bands: {
        ps5_pro: { minCzk: 25000, maxCzk: 45000 },
        ps5_slim: { minCzk: 8000, maxCzk: 21000 },
        ps5_original: { minCzk: 6000, maxCzk: 16000 },
    },
};
