import type { CallNode, CallTree } from "@genesiscz/utils/meetings/call-reading";
import { ICON_WORDS } from "../platforms/call-nodes";

/** Words of the call apps themselves. A mask keeps them, because a parser needs them; every other word is replaced. */
const APP_WORDS = new Set(
    `a an and are at available call camera chat context contributors end for from group guest hand has host in is
    leave list main me meeting menu mic microphone more mute muted of off on open options organizer organiser co-organizer
    participant participants attendee attendees people pin pinned presenter presenting raise raised remotely remove
    row screen self share sharing show speaking spotlighted stop talking the this tile to turn unfamiliar external
    unmute unmuted unpin video view window with you your can't cannot
    hovor hovoru je k kamera kontextová místní mikrofon mikrofonu nabídka dispozici opustit organizátor organizátorka
    prezentující připnout účastník účastníci účastnice vypnout vypnuto vypnutý vypnutá zapnout zapnuto zapnutý zapnutá
    zvednutá ruka host externí ztlumit ztlumeno ztlumený ztlumená ztlumení zrušit lidé`
        .split(/\s+/)
        .filter(Boolean)
);
/**
 * Words that programmers build class names and ids from. They stay in a class name also when a chat message has the same
 * word, because a class name with a hole in it cannot be found again in the app. In a text they are masked.
 */
const CODE_WORDS = new Set(
    `active activity align animation app area aria arrow attached audio aux avatar badge banner bar base before after
    block body border bottom box btn bubble button canvas card cell center child circle class clip close cls col color
    column common component compact container content control controls corner count cover css current dark data default
    dialog disabled display div divider dock dot down drag drawer dynamic edge element ellipsis empty entry error event
    expanded extra fade field fill filled first fit fixed flag flat flex float flow fluent focus font footer form frame
    fui full gallery gap grid gutter half header heading height hidden hide high highlight hint hit hover icon id image
    img indicator info inline inner input inset item key label large last layer layout leading left level light line link
    live loader loading logo long lower major margin mark marker mask max media medium message middle min mini minor
    modal mode name nav new no node none normal notification occlusion old one online outer outline overflow overlay
    padding page panel part person photo picture pill placeholder player popover popup position primary profile progress
    provider pulse quick radius ratio reaction reactions region remote render ring role roster root round rounded scroll
    search secondary section selected separator shadow shape side single size slot small speaker split stage start state
    static status sticky strip stroke style sub surface svg swiper switch tab table tag text theme thin thumb thumbnail
    title toast toggle tool toolbar tooltip top track trailing transition truncate two type ui unit up user value vdi
    visible voice volume wave wide width wrap wrapper zoom`
        .split(/\s+/)
        .filter(Boolean)
);
const WORD = /[\p{L}\p{M}\p{N}@_’'-]+/gu;
const GUID = /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/gi;
/** An account's number. A class name can hold a short hash of a style ("f1a2b3c4"), and a new mark may be one. */
const ACCOUNT = { id: /\d{4,}|(?=[a-f]*\d)[a-f\d]{8,}/gi, class: /\d{6,}|(?=[a-f]*\d)[a-f\d]{12,}/gi };
/** A role is a constant of macOS ("AXButton"). */
const ROLE = /^AX[A-Za-z]+$/;

function letters(index: number): string {
    let rest = index;
    let name = "";

    do {
        name = String.fromCharCode(97 + (rest % 26)) + name;
        rest = Math.floor(rest / 26) - 1;
    } while (rest >= 0);

    return name;
}

const plainLetters = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * Trees whose private words are gone and whose shape is not: the same word gets the same stand-in in every tree, so a
 * name in a tile still matches that name in the people list. Roles, classes, frames and the words of the app stay. An
 * attribute that this class does not know is left out, so a new one never brings a text along.
 */
export class TreeMask {
    private readonly standIns = new Map<string, string>();
    private readonly maskedNames = new Map<string, string>();
    /** The private words as a class name would write them: no accents, no hyphens. */
    private readonly inCode = new Map<string, string>();

    private standIn(plain: string): string {
        const known = this.standIns.get(plain);

        if (known) {
            return known;
        }

        const made = `x${letters(this.standIns.size)}`;
        this.standIns.set(plain, made);

        for (const part of [plainLetters(plain).replace(/[^a-z]/g, ""), ...plainLetters(plain).split(/[^a-z]+/)]) {
            if (part.length > 1 && !this.inCode.has(part)) {
                this.inCode.set(part, made);
            }
        }

        return made;
    }

    private word(word: string): string {
        const plain = word.normalize("NFC").toLowerCase();

        if (APP_WORDS.has(plain) || ICON_WORDS.has(word)) {
            return word;
        }

        if (/^\p{N}+$/u.test(word)) {
            return "0".repeat(word.length);
        }

        const known = this.standIn(plain);
        return /^\p{Lu}/u.test(word) ? known[0]!.toUpperCase() + known.slice(1) : known;
    }

    /**
     * Names that the readings of the call know, so a class name that holds one is masked before a text shows it. True
     * when one of them has a word that was not known yet.
     */
    learn(names: readonly string[]): boolean {
        const known = this.standIns.size;

        for (const name of names) {
            this.text(name);
        }

        return this.standIns.size > known;
    }

    private text(text: string | undefined): string | undefined {
        return text?.replace(WORD, (word) => this.word(word));
    }

    /**
     * Whether letters of a class name are private: a private word alone, or private words together ("alicesmith",
     * "asmith", "avataralice") with nothing beside them but an initial and words of code.
     */
    private isPrivate(part: string): boolean {
        if (CODE_WORDS.has(part) || APP_WORDS.has(part)) {
            return false;
        }

        if (this.inCode.has(part)) {
            return true;
        }

        const fits = (from: number, hasPrivate: boolean, initials: number): boolean => {
            if (from === part.length) {
                return hasPrivate;
            }

            // A name can have two letters ("Li"); a word of code that short does not count, or anything would fit.
            for (let to = part.length; to > from + 1; to -= 1) {
                const piece = part.slice(from, to);
                const isCode = piece.length > 2 && (CODE_WORDS.has(piece) || APP_WORDS.has(piece));

                if ((isCode || this.inCode.has(piece)) && fits(to, hasPrivate || !isCode, initials)) {
                    return true;
                }
            }

            return initials === 0 && fits(from + 1, hasPrivate, 1);
        };
        return fits(0, false, 0);
    }

    /** An id or a class name: code of the app, without a private word or an account's number in it. */
    private code(name: string, kind: keyof typeof ACCOUNT): string {
        if (/[^\w-]/.test(name)) {
            const known = this.maskedNames.get(name) ?? `masked-${letters(this.maskedNames.size)}`;
            this.maskedNames.set(name, known);
            return known;
        }

        return name
            .replace(GUID, "0")
            .replace(ACCOUNT[kind], "0")
            .replace(/[A-Za-z]+/g, (part) => {
                const plain = part.toLowerCase();
                return this.isPrivate(plain) ? (this.inCode.get(plain) ?? "masked") : part;
            });
    }

    /** A class name on its own, with the words that every tree so far brought. */
    className(name: string): string {
        return this.code(name, "class");
    }

    private node(node: CallNode, step: "texts" | "codes"): CallNode {
        const { role, subrole, frame, label, value, id, classes, children } = node;
        const text = (one: string | undefined) => (step === "texts" ? this.text(one) : one);
        const code = (one: string, kind: "id" | "class") => (step === "codes" ? this.code(one, kind) : one);
        return {
            role: ROLE.test(role) ? role : "masked",
            ...(subrole ? { subrole: ROLE.test(subrole) ? subrole : "masked" } : {}),
            ...(label ? { label: text(label) } : {}),
            ...(value ? { value: text(value) } : {}),
            ...(id ? { id: code(id, "id") } : {}),
            ...(classes ? { classes: classes.map((name) => code(name, "class")) } : {}),
            ...(frame ? { frame } : {}),
            ...(children ? { children: children.map((child) => this.node(child, step)) } : {}),
        };
    }

    /** All trees together: an id or a class name is checked against the words of every one. */
    trees(trees: readonly CallTree[]): CallTree[] {
        return trees
            .map((tree) => ({ ...tree, windows: tree.windows.map((window) => this.node(window, "texts")) }))
            .map(({ bundleId, url, complete, windows }) => {
                const site = url?.match(/^https?:\/\/[^/?#]+/)?.[0];
                return {
                    bundleId,
                    pid: 0,
                    ...(site ? { url: `${site}/aaa-bbbb-ccc` } : {}),
                    complete,
                    windows: windows.map((window) => this.node(window, "codes")),
                };
            });
    }
}
