import { logger } from "@genesiscz/utils/logger";
import { detectLanguage } from "@genesiscz/utils/macos/nlp";
import { OWN_VOICE_LANGUAGES, type OwnVoiceLanguage } from "./schemas";

const { log } = logger.scoped("voices");
/** Czech and Slovak share many words, so in a short sentence only a sure answer beats the language of the voice. */
const SURE = 0.9;
const SIBLINGS: ReadonlySet<string> = new Set<OwnVoiceLanguage>(["cs", "sk"]);

/**
 * The language that a learned voice reads a text in when nobody named one: a Czech voice reads an English message in
 * English. A text in a language that no learned voice speaks is read in the language of the voice.
 */
export async function spokenLanguage(text: string, own: string, detect = detectLanguage): Promise<string> {
    try {
        const { language, confidence } = await detect(text);
        const known = OWN_VOICE_LANGUAGES.find((code) => code === language);
        const isUnsure = SIBLINGS.has(language) && SIBLINGS.has(own) && confidence < SURE;
        return known && !isUnsure ? known : own;
    } catch (error) {
        log.debug({ error }, "[voices] the language of a text is not known here");
        return own;
    }
}
