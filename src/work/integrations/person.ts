/**
 * The owner's yes for a text that goes out: a request in a window of his. It is read back from the request journal of the
 * person area, never from a caller's word, and only for the exact text that he saw.
 */
import { spawnToolDetached } from "@genesiscz/utils/cli/tools";
import { createRequestJournal } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import { answeredInWindow, type NoticeInput } from "@genesiscz/utils/genesis-tools/areas/person/request";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import { refuseHostEffectInTest } from "@genesiscz/utils/test-process";
import type { OutboxAsk, OutboxPerson } from "@genesiscz/utils/work/integrations/outbox";

const noticeOf = ({ id, title, text }: OutboxAsk): NoticeInput => ({
    kind: "notice",
    id,
    title,
    reason: text,
    buttons: { confirm: "Send it", decline: "Do not send" },
});

/** null in a sandbox home: a probe or a copy reaches neither the real person nor anybody outside. */
export function outboxPerson({
    journal = createRequestJournal,
    show = showDetached,
    sandboxed = sandboxInstalled(),
} = {}): OutboxPerson | null {
    if (sandboxed) {
        return null;
    }

    return {
        async ask(request) {
            const { created } = await journal().postOnce({ input: noticeOf(request) });

            // One window for each question. One that he closed stays in his list of waiting requests.
            if (created) {
                show(request.id);
            }
        },
        async answer(request) {
            const view = journal().get(request.id);

            if (view === null || view.state === "waiting") {
                return "waits";
            }

            const { title, reason, buttons } = noticeOf(request);
            const asked = view.request;
            const same =
                asked.title === title &&
                asked.reason === reason &&
                asked.buttons?.confirm === buttons?.confirm &&
                asked.buttons?.decline === buttons?.decline;

            if (view.outcome.status === "declined") {
                return "no";
            }

            return same && answeredInWindow(view.outcome) ? "yes" : "closed";
        },
        async takeBack(id) {
            if (journal().get(id)?.state === "waiting") {
                await journal().withdraw(id);
            }
        },
    };
}

/** The worker shows the window and stays for the answer, so the caller does not wait for a person. */
function showDetached(id: string): void {
    refuseHostEffectInTest("request worker", "Give outboxPerson a show of your own in tests.");
    spawnToolDetached(["genesis-tools", "request", "run", "--", id], { reparent: true });
}
