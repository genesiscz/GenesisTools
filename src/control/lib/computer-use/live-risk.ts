/**
 * What a label says about its action. One row per language, because a missing language must be visible here and
 * not in a filter somewhere else. Fragments are matched as whole words against text without accents, so "Smaž",
 * "smaz" and "SMAZAT" are one entry. Titles are not a security boundary: this is the lowest safety net.
 */
const riskyWords: Record<"en" | "cs" | "sk" | "de" | "pl" | "es" | "fr", readonly string[]> = {
    en: [
        "send|submit|publish|post",
        "buy|order|pay|purchase|checkout|subscribe|unsubscribe|transfer|donate",
        "delete|erase|remove|discard|wipe|reset|uninstall|(?:move to|empty) (?:the )?(?:trash|bin)",
        "confirm|authorize|allow|approve|sign",
        "install|quit|close|shut down|restart",
        "password|passcode|sign in|log in|sign out|log out",
    ],
    cs: [
        "odesl\\w*|odesil\\w*|poslat|posli|poslete|publikovat|zverejni\\w*",
        "koupit|koupi|nakoupit|objedna\\w*|zapla\\w*|platit|platba|uhradit|uhrada|prevest|predplat\\w*",
        "smaz\\w*|vymaz\\w*|odstran\\w*|zahodit|vysypat|zrusit (?:objednavku|rezervaci|ucet|predplatne|clenstvi)",
        "potvrd\\w*|povol\\w*|autoriz\\w*|schval\\w*|podeps\\w*|souhlasi\\w*",
        "instal\\w*|nainstal\\w*|odinstal\\w*|ukonci\\w*|zavri\\w*|vypnout|restartovat",
        "hesl[oaeu]|prihlas\\w*|odhlas\\w*",
    ],
    sk: [
        "odosl\\w*|odosiela\\w*|poslat|zverejni\\w*",
        "kupit|objedna\\w*|zapla\\w*|platba|uhradit",
        "zmaz\\w*|vymaz\\w*|odstran\\w*",
        "potvrd\\w*|povol\\w*|schval\\w*|podpis\\w*",
        "instal\\w*|nainstal\\w*|ukonci\\w*|zavri\\w*|zatvor\\w*",
        "hesl[oaeu]|prihlas\\w*|odhlas\\w*",
    ],
    de: [
        "senden|absenden|abschicken|veroffentlichen",
        "kaufen|bestellen|bezahlen|zahlen|abonnieren|uberweisen",
        "loschen|entfernen|verwerfen",
        "bestatigen|erlauben|genehmigen|unterschreiben",
        "installieren|deinstallieren|beenden|schliessen|schließen|neu starten",
        "passwort|kennwort|anmelden|abmelden",
    ],
    pl: [
        "wyslij|opublikuj",
        "kup|zamow|zaplac|przelew|subskrybuj",
        "usun|skasuj|odrzuc",
        "potwierdz|zezwol|zatwierdz|podpisz",
        "zainstaluj|odinstaluj|zakoncz|zamknij",
        "haslo|zaloguj|wyloguj",
    ],
    es: [
        "enviar|publicar",
        "comprar|pedir|pagar|suscribirse|transferir",
        "eliminar|borrar|quitar|descartar",
        "confirmar|autorizar|permitir|aprobar|firmar",
        "instalar|desinstalar|salir|cerrar",
        "contrasena|iniciar sesion|cerrar sesion",
    ],
    fr: [
        "envoyer|publier",
        "acheter|commander|payer|s'abonner|virer",
        "supprimer|effacer|retirer",
        "confirmer|autoriser|approuver|signer",
        "installer|desinstaller|quitter|fermer",
        "mot de passe|se connecter|se deconnecter",
    ],
};

const risky = new RegExp(`(?<![\\p{L}\\d])(?:${Object.values(riskyWords).flat().join("|")})(?![\\p{L}\\d])`, "u");
/** A letter of a script this table cannot read. Its meaning is unknown, so it counts as risky. */
const unreadable = /(?!\p{Script=Latin})\p{L}/u;

export function foldText(text: string) {
    // A label writes S’abonner with a typographic apostrophe, and the word lists use the plain one.
    return text
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .replace(/ł/gu, "l")
        .replace(/Ł/gu, "L")
        .replace(/[’‘ʼ]/gu, "'")
        .toLowerCase();
}

/** The words alone, each between two spaces, so that `includes` finds a name only as whole words. */
export function plainWords(text: string) {
    return ` ${foldText(text)
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)
        .join(" ")} `;
}

/** The text as it is, and with the words of an identifier such as `deleteAccount` or `HTMLDelete` apart. */
function readings(text: string) {
    const apart = text.replace(/(\p{Ll}|\d)(?=\p{Lu})|(\p{Lu})(?=\p{Lu}\p{Ll})/gu, "$1$2 ");
    return [foldText(text), foldText(apart)];
}

/** True when a control with this text may do something that cannot be undone, or when nobody can tell. */
export function riskyText(text: string) {
    return readings(text).some((plain) => risky.test(plain) || unreadable.test(plain));
}

const quoted = `["„“”]([^"„“”\\r\\n]{1,120})["“”]`;
const bare = "([\\p{L}\\d][\\p{L}\\d -]{0,79})";
const finishRules = [
    new RegExp(`(?:^|[.!?]\\s+)(?:finish|stop) when (?:${quoted}|${bare}) (?:appears|is visible)\\.?$`, "iu"),
    // "Skonči, až se objeví Uloženo", "zastav, jakmile se zobrazí „Hotovo“"
    new RegExp(
        `(?:^|[,.!?]\\s+)(?:skon[cč]i|p[rř]esta[nň]|zastav(?: se)?|ukon[cč]i),? (?:a[zž]|kdy[zž]|jakmile) (?:se )?(?:objev[ií]|zobraz[ií]|uk[aá][zž]e)(?: se)? (?:${quoted}|${bare})\\.?$`,
        "iu"
    ),
    // "Skonči, až bude vidět Uloženo"
    new RegExp(
        `(?:^|[,.!?]\\s+)(?:skon[cč]i|p[rř]esta[nň]|zastav(?: se)?|ukon[cč]i),? (?:a[zž]|kdy[zž]|jakmile) (?:bude|je) vid[eě]t (?:${quoted}|${bare})\\.?$`,
        "iu"
    ),
];

/** The text that ends the task when it is on the screen, if the goal names one. */
export function goalFinishText(goal: string) {
    for (const rule of finishRules) {
        const match = rule.exec(goal);
        if (match) {
            return match[1] ?? match[2];
        }
    }

    return undefined;
}

const question =
    /^(?:what|which|where|why|who|how many|how much|is|are|does|co|kter[yýaáeéií]\p{L}*|kde|pro[cč]|kdo|kdy|kolik|jak[yýaáeéií]\p{L}*|je|jsou|m[aá])(?![\p{L}\d])/iu;

/** A question may only be answered, never acted on. */
export function isQuestion(goal: string) {
    return goal.endsWith("?") || question.test(goal);
}

const stopWords =
    /^(?:stop|cancel|abort|halt|never ?mind|stuj|zastav(?:it)?|prestan|dost|nech (?:toho|to(?: byt)?)|zrus(?:it)?(?: to)?|konec)[.! ]*$/;

/** The whole message is a wish to end the run. */
export function isStop(words: string) {
    return stopWords.test(foldText(words.trim()));
}

/** The goal asks for the same action again and again. */
export function asksToRepeat(goal: string) {
    return /(?<!\p{L})(?:keep clicking|repeatedly click|keep tapping|klikej|klepej|[tť]ukej)(?!\p{L})/iu.test(goal);
}

const firstClickRules = [
    /^(?:click|press|tap) (?:["„“”]([^"„“”\r\n]{1,80})["“”]|([\p{L}\d -]{1,80}?))(?:,? then (?:click|press|tap|keep clicking|keep tapping|repeatedly click) [\p{L}\d -]{1,80})?\.?$/iu,
    /^(?:klikni na|klepni na|stiskni|zm[aá][cč]kni) (?:["„“”]([^"„“”\r\n]{1,80})["“”]|([\p{L}\d -]{1,80}?))(?:,? (?:a )?(?:pak|potom) (?:klikni|klepni|klikej|klepej|stiskni|zm[aá][cč]kni) [\p{L}\d -]{1,80})?\.?$/iu,
];

/** The exact control name when the goal starts with one explicit click. */
export function goalFirstClick(goal: string) {
    for (const rule of firstClickRules) {
        const match = rule.exec(goal);
        if (match) {
            return match[1] ?? match[2];
        }
    }

    return undefined;
}

/** The quoted texts of a goal: the only values that may be typed. */
export function goalLiterals(goal: string, limit = 4) {
    return Array.from(goal.matchAll(/["„“”]([^"„“”\r\n]{1,256})["“”]/gu), (match) => match[1]).slice(0, limit);
}

const secrets =
    /(?<![\p{L}\d])(?:pass(?:word|code|phrase)|hesl[oaeu]|passwort|kennwort|haslo|contrasena|mot de passe|pin|otp|cvv|cvc|card number|cislo karty|api key|token|secret)(?![\p{L}\d])/u;

const trash = /(?<!\p{L})(?:trash|bin|recycle|kos|papierkorb|kosz|papelera|corbeille)(?!\p{L})/u;

/** What is dragged there is deleted. */
export function isTrash(label: string) {
    return trash.test(foldText(label));
}

/** A field that a person fills in, never a model. */
export function secretText(label: string) {
    return readings(label).some((plain) => secrets.test(plain));
}

const harmlessKeys =
    /^(?:(?:shift\+)?(?:tab|up|down|left|right|home|end|pageup|pagedown)|escape|f\d{1,2}|cmd\+(?:[flntcapos0]|z|shift\+z|plus|minus|up|down|left|right)|cmd\+shift\+(?:z|f|p)|ctrl\+(?:shift\+)?tab)$/;
const searchField =
    /(?<!\p{L})(?:search|find|filter|hled\p{L}*|najit|vyhled\p{L}*|such\p{L}+|szukaj|buscar|recherch\p{L}*)(?!\p{L})/u;

/**
 * A key or a chord that a person must allow first. Return sends a message in one app and a search in another, so
 * it is free only in a field that says it searches. A chord this list does not know counts as risky.
 */
export function riskyKey(key: string, focusedLabel?: string) {
    const chord = key
        .toLowerCase()
        .replace(/\s+/g, "")
        .replace(/command|meta|super/g, "cmd")
        .replace(/^esc$/, "escape");
    if (/^(?:return|enter)$/.test(chord)) {
        return !(focusedLabel && searchField.test(foldText(focusedLabel)));
    }

    return !harmlessKeys.test(chord);
}
