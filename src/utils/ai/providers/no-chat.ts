/** The `language()` of a provider that has no chat: it says so in words, and not with a 404 later. */
export function noChat(providerId: string, serves: string): (modelId: string) => never {
    return (modelId) => {
        throw new Error(`${providerId} has no chat models (asked for "${modelId}"). It makes ${serves} only.`);
    };
}
