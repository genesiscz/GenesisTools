/** Sends a pasted or dropped file to the web door, which keeps a copy and points the item at it (ADR 0059). */
import { ownRequestId } from "@app/work/ui/lib/api";
import { workClient } from "@app/work/ui/lib/connection";
import { SafeJSON } from "@genesiscz/utils/json";
import { WORK_ROUTES } from "@genesiscz/utils/work/remote/routes";

/** A refusal that the same file always gets (too large, empty), so sending it again cannot help. */
export class UploadRefusal extends Error {}

export async function uploadAttachment(ref: string, file: File): Promise<void> {
    const { base } = await workClient();
    const query = new URLSearchParams({ name: file.name, request: ownRequestId() });
    const response = await fetch(`${base}${WORK_ROUTES.attach.path(ref)}?${query}`, {
        method: "POST",
        credentials: base === "" ? "same-origin" : "include",
        headers: { "content-type": file.type || "application/octet-stream", "x-work-surface": "web" },
        body: file,
    });
    const text = await response.text();
    let body: unknown = null;

    try {
        body = SafeJSON.parse(text, { strict: true });
    } catch (error) {
        console.debug("[work] an attach answer that is not JSON", error);
    }

    const read = (key: string): unknown =>
        body !== null && typeof body === "object" ? Reflect.get(body, key) : undefined;

    if (response.ok && read("ok") === true) {
        return;
    }

    const diagnostics = read("diagnostics");
    const first: unknown = Array.isArray(diagnostics) ? diagnostics[0] : undefined;
    const said =
        read("message") ?? (first !== null && typeof first === "object" ? Reflect.get(first, "message") : undefined);
    const words = typeof said === "string" ? said : `The file was not kept (${response.status}).`;
    throw response.status === 413 || response.status === 400 ? new UploadRefusal(words) : new Error(words);
}
