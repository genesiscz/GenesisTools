import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { summarizeSample } from "@genesiscz/utils/math";
import { withFixture, withScratch } from "../lib/bench/fixture";
import { ComputerUse } from "../lib/computer-use/session";
import { setCursorFeedbackEnabled } from "../lib/runner";

/**
 * Plain commands on the real native side: from the text to the input that the window received, without a model.
 * Starts only the bench fixture, in the background.
 */
const help = `Usage: bun src/control/scripts/instant-smoke.ts
Says 50 commands (25 in Czech) and 20 sentences that must start nothing to a test window, and prints what arrived.`;

const down = 1;
const up = -1;
type Proof = { key: string } | { event: string } | { text: string } | { x: number } | { y: number };
const keys = {
    top: "home",
    end: "end",
    next: "ctrl-tab",
    previous: "ctrl-shift-tab",
    tab: "cmd-t",
    larger: "cmd-+",
    smaller: "cmd--",
    actual: "cmd-0",
    find: "cmd-f",
    undo: "cmd-z",
    redo: "cmd-shift-z",
    all: "cmd-a",
    copy: "cmd-c",
    save: "cmd-s",
    escape: "escape",
    palette: "cmd-shift-p",
};
const phrases: Array<[string, Proof]> = [
    ["scroll down", { y: down }],
    ["please scroll down", { y: down }],
    ["page up", { y: up }],
    ["scroll left", { x: up }],
    ["scroll right please", { x: down }],
    ["scroll to the top", { key: keys.top }],
    ["go to the end", { key: keys.end }],
    ["next tab", { key: keys.next }],
    ["previous tab", { key: keys.previous }],
    ["open a new tab", { key: keys.tab }],
    ["zoom in", { key: keys.larger }],
    ["zoom out", { key: keys.smaller }],
    ["actual size", { key: keys.actual }],
    ["find", { key: keys.find }],
    ["undo that", { key: keys.undo }],
    ["redo", { key: keys.redo }],
    ["again", { key: keys.redo }],
    ["select all", { key: keys.all }],
    ["save", { key: keys.save }],
    ["press escape", { key: keys.escape }],
    ["press cmd+shift+p", { key: keys.palette }],
    ["click Save", { event: "press Save" }],
    ['click on the "New York" button', { event: "press New York" }],
    ['type "Q4 report" in the Subject field', { text: "Q4 report" }],
    ["export as PDF", { event: "menu Export as PDF…" }],
    ["sjeď dolů", { y: down }],
    ["posuň se dolů, prosím", { y: down }],
    ["roluj nahoru", { y: up }],
    ["posuň doleva", { x: up }],
    ["posuň doprava", { x: down }],
    ["jdi na začátek", { key: keys.top }],
    ["jdi na konec", { key: keys.end }],
    ["další karta", { key: keys.next }],
    ["přepni na předchozí kartu", { key: keys.previous }],
    ["otevři nový panel", { key: keys.tab }],
    ["přibliž", { key: keys.larger }],
    ["oddal", { key: keys.smaller }],
    ["původní velikost", { key: keys.actual }],
    ["hledej", { key: keys.find }],
    ["vrať to zpět", { key: keys.undo }],
    ["opakovat změnu", { key: keys.redo }],
    ["znovu", { key: keys.redo }],
    ["vyber vše", { key: keys.all }],
    ["zkopíruj to", { key: keys.copy }],
    ["ulož to", { key: keys.save }],
    ["stiskni escape", { key: keys.escape }],
    ["klikni na Uložit", { event: "press Uložit" }],
    ["stiskni tlačítko „Příští týden“", { event: "press Příští týden" }],
    ['napiš "Žluťoučký kůň" do pole Předmět', { text: "Žluťoučký kůň" }],
    ["Exportovat jako PDF", { event: "menu Exportovat jako PDF…" }],
];
const tricks = [
    "do not scroll down",
    "don't scroll",
    "never click Save",
    "scroll down?",
    "should I click Save",
    "scroll down and click Save",
    "scroll down until you see the total",
    "undo the last three changes",
    "stop scrolling down",
    "do not press escape",
    "click Save later",
    "find the invoice of June",
    "neposouvej dolů",
    "nescrolluj dolů",
    "neklikej na Uložit",
    "sjeď dolů a klikni na Uložit",
    "mám kliknout na Uložit?",
    "další karta ne",
    "neexportovat jako PDF",
    "scroll down\nclick Save",
];

interface Seen {
    events: string[];
    /** When the last input arrived, in milliseconds since 1970. */
    at: number;
    texts: string[];
    x: number;
    y: number;
}

if (Bun.argv.includes("--help")) {
    out.print(help);
    process.exit(0);
}

setCursorFeedbackEnabled(false);
const failures: string[] = [];
const times: number[] = [];
let asked = 0;
await withScratch("instant", (folder) =>
    withFixture({ scene: "phrases", seed: 1, folder }, async ({ pid, rows }) => {
        const computer = new ComputerUse({
            livePlanner: async () => ({
                async plan({ onText }) {
                    asked++;
                    onText('stop "a model would read this"\n');
                    return { totalMs: 0, sentBytes: 0 };
                },
                close() {},
            }),
        });
        const read = () => (rows().findLast((row) => row.kind === "state") as { state?: Seen } | undefined)?.state;
        /** The fixture writes its state ten times a second. */
        async function settled(changed: (now: Seen) => boolean) {
            const deadline = performance.now() + 800;
            for (;;) {
                const now = read();
                const late = performance.now() > deadline;
                if (now && (changed(now) || late)) {
                    return now;
                }
                if (late) {
                    throw new Error("The fixture wrote no state within 800 ms.");
                }
                await Bun.sleep(30);
            }
        }
        try {
            const live = computer.live({ app: String(pid), timeout_ms: 20_000 });
            const say = (goal: string) =>
                live.drive({
                    goal,
                    model: { kind: "session", model: "script", share_window: true },
                    picture: "never",
                    confirm: "refuse",
                });
            await live.observe();
            for (const [phrase, proof] of phrases) {
                const before = await settled(() => true);
                const count = before.events.length;
                const arrived = (now: Seen) => {
                    if ("x" in proof) {
                        return Math.sign(now.x - before.x) === proof.x;
                    }
                    if ("y" in proof) {
                        return Math.sign(now.y - before.y) === proof.y;
                    }
                    if ("text" in proof) {
                        return now.texts.includes(proof.text);
                    }
                    const wanted = "key" in proof ? `key ${proof.key}` : proof.event;
                    return now.events.length === count + 1 && now.events.at(-1) === wanted;
                };
                const calls = live.timings.length;
                await Bun.sleep(450);
                const spoken = Date.now();
                const start = performance.now();
                const result = await say(phrase);
                const doneMs = performance.now() - start;
                const now = await settled(arrived);
                const inputMs = now.at - spoken;
                const pass = result.ok && result.pace === "instant" && arrived(now);
                times.push(inputMs);
                if (!pass) {
                    failures.push(phrase);
                }
                out.result({
                    phrase,
                    pass,
                    inputMs: Math.round(inputMs),
                    doneMs: Math.round(doneMs),
                    native: live.timings.slice(calls).map((row) => `${row.command} ${Math.round(row.ms)}`),
                    ...(pass ? {} : { error: result.ok ? undefined : result.error, now }),
                });
            }
            for (const phrase of tricks) {
                const before = SafeJSON.stringify(await settled(() => true));
                const result = await say(phrase);
                await Bun.sleep(250);
                const pass = result.pace !== "instant" && SafeJSON.stringify(read()) === before;
                if (!pass) {
                    failures.push(phrase);
                }
                out.result({ trick: phrase, pass });
            }
        } finally {
            computer.close_session();
        }
    })
);
out.result({
    phrases: phrases.length,
    tricks: tricks.length,
    failures,
    askedAModel: asked,
    inputMs: summarizeSample(times),
});
process.exitCode = failures.length ? 1 : 0;
