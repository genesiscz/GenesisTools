import { logger } from "@genesiscz/utils/logger";
import { profiler } from "@genesiscz/utils/profile";
import { appNamed } from "./live-apps";
import type { Drive } from "./live-contract";
import { Halt, Hands, type HandsDriver, type StepReceipt } from "./live-hands";
import { foldText, isQuestion } from "./live-risk";
import type { ActionStep, ScriptStep } from "./live-script";

const prof = profiler.scope("control-live");
const log = logger.child({ component: "control:instant" });

/** One phrase that needs no model. */
export type InstantStep = ActionStep | Extract<ScriptStep, { op: "open" }>;
export interface InstantContext {
    /** The apps this run may go to, the first one included. */
    apps: string[];
    /** What the last phrase of this session did, for "again". */
    last?: InstantStep;
}

const scroll = (direction: "up" | "down" | "left" | "right"): InstantStep => ({ op: "scroll", direction });
const key = (chord: string): InstantStep => ({ op: "key", key: chord });

/**
 * Whole phrases, without accents and in small letters. A phrase stands here only when it means the same in every
 * app. The rest is asked of the menus of the app: "back" is a different command in a browser and in an editor.
 */
const phrases: Array<{ step: InstantStep; en: string; cs: string }> = [
    {
        step: scroll("down"),
        en: "(?:(?:scroll|page) )?down",
        cs: "(?:(?:sjed|jed|posun(?: se)?|roluj|scrolluj|skroluj) )?(?:dolu|niz|nize)",
    },
    {
        step: scroll("up"),
        en: "(?:(?:scroll|page) )?up",
        cs: "(?:(?:vyjed|jed|posun(?: se)?|roluj|scrolluj|skroluj) )?(?:nahoru|vys|vyse)",
    },
    { step: scroll("left"), en: "scroll (?:to the )?left", cs: "(?:posun(?: se)?|roluj|scrolluj) (?:doleva|vlevo)" },
    {
        step: scroll("right"),
        en: "scroll (?:to the )?right",
        cs: "(?:posun(?: se)?|roluj|scrolluj) (?:doprava|vpravo)",
    },
    {
        step: key("home"),
        en: "(?:scroll|go|jump) to (?:the )?(?:top|start|beginning)",
        cs: "(?:jdi|jed|skoc|vrat se|posun se) (?:uplne nahoru|na (?:zacatek|vrchol))",
    },
    {
        step: key("end"),
        en: "(?:scroll|go|jump) to (?:the )?(?:bottom|end)",
        cs: "(?:jdi|jed|skoc|posun se) (?:uplne dolu|na (?:konec|spodek))",
    },
    {
        step: key("ctrl+tab"),
        en: "(?:go to (?:the )?)?next tab",
        cs: "(?:prepni na |jdi na )?(?:dalsi|nasledujici) (?:karta|kartu|panel|zalozka|zalozku)",
    },
    {
        step: key("ctrl+shift+tab"),
        en: "(?:go to (?:the )?)?previous tab",
        cs: "(?:prepni na |jdi na )?predchozi (?:karta|kartu|panel|zalozka|zalozku)",
    },
    { step: key("cmd+t"), en: "(?:open (?:a )?)?new tab", cs: "(?:otevri )?(?:nova|novou|novy) (?:karta|kartu|panel)" },
    { step: key("cmd+plus"), en: "zoom in", cs: "pribliz(?:it)?" },
    { step: key("cmd+minus"), en: "zoom out", cs: "oddal(?:it)?" },
    { step: key("cmd+0"), en: "actual size|reset (?:the )?zoom", cs: "(?:skutecna|puvodni) velikost" },
    { step: key("cmd+f"), en: "find|search|open search", cs: "najdi|hledej|hledat|vyhledat|otevri hledani" },
    { step: key("cmd+z"), en: "undo(?: (?:that|it))?", cs: "(?:vrat|vezmi) (?:to|zmenu) zpet|odvolat|odvolej" },
    { step: key("cmd+shift+z"), en: "redo(?: (?:that|it))?", cs: "opakovat zmenu|obnov zmenu" },
    { step: key("cmd+a"), en: "select (?:all|everything)", cs: "(?:vyber|oznac) vse(?:chno)?" },
    { step: key("cmd+c"), en: "copy(?: (?:that|it))?", cs: "zkopiruj(?: to)?|kopiruj" },
    { step: key("cmd+s"), en: "save(?: (?:that|it))?", cs: "uloz(?: to)?" },
];
const table = phrases.map(({ step, en, cs }) => ({ step, form: new RegExp(`^(?:${en}|${cs})$`) }));

// Not a tab switch: the rest of the sentence would then act in the tab it went to, or switch once more.
const glances: ReadonlySet<string> = new Set(["home", "end"]);

/** Only the view moves: a step like this can start before the sentence is final. */
export function isGlance(step: InstantStep) {
    return step.op === "scroll" || (step.op === "key" && glances.has(step.key));
}

const again = /^(?:again|once more|do (?:that|it) again|repeat(?: (?:that|it))?|znovu|jeste jednou|opakuj(?: to)?)$/;
// "now" and "ted" are not cut from the end: "click Buy Now" names a control.
const polite = /^(?:please|now|prosim(?: te)?|ted)[, ]+|[, ]+(?:please|prosim(?: te)?)$|[.! ]+$/;
const chord =
    /^(?:press|hit|stiskni|zmackni) ((?:(?:cmd|command|ctrl|control|alt|option|shift)\+)*(?:[a-z0-9]|f\d{1,2}|escape|esc|tab|return|enter|space|up|down|left|right|home|end|pageup|pagedown))$/;

const letters = '[^"„“”\\r\\n]';
/** Quotes are allowed around a name and required around a text to type. */
const name = `["„“”]?(${letters}{1,80}?)["“”]?`;
const press = [
    new RegExp(`^(?:click|press|tap)(?: on)? (?:the )?${name}(?: button)?$`, "iu"),
    new RegExp(`^(?:klikni na|klepni na|stiskni|zm[aá][cč]kni) (?:tla[cč][ií]tko )?${name}$`, "iu"),
];
const fill = [
    new RegExp(
        `^(?:type|write|enter|put) ["„“](${letters}{1,256})["“”] (?:in|into) (?:the )?${name}(?: field)?$`,
        "iu"
    ),
    new RegExp(
        `^(?:napi[sš]|zadej|vypl[nň]|dopl[nň]) ["„“](${letters}{1,256})["“”] do (?:pole |pol[ií][cč]ka )?${name}$`,
        "iu"
    ),
];
const goTo = [
    /^(?:open|launch|switch to|go to) (?:the )?(.{1,80}?)(?: app)?$/iu,
    /^(?:otev[rř]i|spus[tť]|p[rř]epni na|p[rř]ejdi do) (?:aplikaci )?(.{1,80})$/iu,
];
const choose = /^(?:choose|select|vyber|zvol) (?:the menu |v menu |z menu )?["„“”]?(.{1,80}?)["“”]?$/iu;
/** A longer phrase is a sentence, and the menus are not read for it. */
const MENU_WORDS = 6;

/** "Click Up, then Down" names two steps, and no control has that name. */
const secondPart = /,|(?<!\p{L})(?:then|after|afterwards|pak|potom|nakonec)(?!\p{L})/iu;

function first(forms: RegExp[], text: string) {
    for (const form of forms) {
        const match = form.exec(text);
        if (match) {
            return match.slice(1);
        }
    }

    return undefined;
}

function plainWords(goal: string) {
    let text = goal.normalize("NFC").trim();
    for (;;) {
        const match = polite.exec(foldText(text));
        if (!match) {
            return text;
        }
        // The folded text has the same length, because the accents of NFC letters are not letters of their own.
        text = match.index === 0 ? text.slice(match[0].length) : text.slice(0, match.index);
    }
}

/**
 * The one step that this phrase names, or nothing when a model has to read it. Every form covers the whole phrase,
 * so a sentence with "do not", a question or a second part names no step. A click and a menu item count only when
 * the window or the menus have exactly that name, which `runInstant` finds out.
 */
export function readInstant(goal: string, { apps, last }: InstantContext): InstantStep | undefined {
    const text = plainWords(goal);
    if (!text || text.length > 400 || /[\r\n]/.test(goal) || isQuestion(goal.trim())) {
        return undefined;
    }
    const plain = foldText(text);
    const known = table.find(({ form }) => form.test(plain));
    if (known) {
        return known.step;
    }
    if (again.test(plain)) {
        return last;
    }
    const pressed = chord.exec(plain);
    if (pressed && pressed[1].length > 1) {
        return key(pressed[1]);
    }
    if (secondPart.test(text.replace(/["„“][^"„“”]*["“”]/gu, ""))) {
        return undefined;
    }
    const typed = first(fill, text);
    if (typed) {
        return { op: "type", text: typed[0], target: { name: typed[1] } };
    }
    const [clicked] = first(press, text) ?? [];
    if (clicked) {
        return { op: "click", target: { name: clicked } };
    }
    const wanted = first(goTo, text)?.[0].toLowerCase();
    const app = wanted && appNamed(wanted, apps);
    if (app) {
        return { op: "open", app };
    }
    const title = choose.exec(text)?.[1] ?? text;
    return title.split(/\s+/).length > MENU_WORDS ? undefined : { op: "menu", path: [title] };
}

/** Nothing is waited for: a name that is not there now is a job for the planner. */
const patience = { findMs: 0, findStillMs: 0 };

/**
 * Runs a phrase without a model. Returns nothing when it named nothing in this window and nothing was sent: the
 * caller then asks the model, as for any other goal.
 */
export async function runInstant(step: InstantStep, plan: Drive, driver: Omit<HandsDriver, "satisfied">) {
    const start = performance.now();
    const hands = new Hands(plan, { ...driver, satisfied: () => false, patience });
    const receipt: StepReceipt = { effect: "none" };
    let problem: string | undefined;
    let needs: string | undefined;
    try {
        await hands.observe();
        await hands.run(step, receipt);
        await hands.settle();
    } catch (error) {
        const nothingSent = receipt.effect === "none" || receipt.effect === "not_started";
        const isOver = driver.budget.signal.aborted || (error instanceof Halt && error.kind !== "hold");
        if (nothingSent && !isOver) {
            log.debug({ error }, "a plain phrase did not fit this window, so a model reads it");
            return undefined;
        }
        problem = error instanceof Error ? error.message : "The phrase failed";
        needs = error instanceof Halt ? error.needs : undefined;
    }
    const endMs = performance.now() - start;
    prof.record("instant", endMs);
    // Told only now: before, nobody knows if this phrase is a command or a goal for the planner.
    driver.onProgress?.({ kind: "step", step: plan.goal });
    const report = {
        pace: "instant" as const,
        completed: problem === undefined ? 1 : 0,
        changes: hands.changes,
        steps: [{ step, ...receipt, endMs }],
        metrics: driver.budget.snapshot(),
    };
    if (problem !== undefined) {
        return {
            ok: false as const,
            status: "stopped" as const,
            error: problem,
            ...(needs ? { needs } : {}),
            ...report,
        };
    }

    return { ok: true as const, status: "reported" as const, state: hands.page.state, ...report };
}
