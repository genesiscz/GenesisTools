/** Whether GenesisTools did not get his yes for the vault, where the keys of his accounts lie. */
export function refusedByVault(error: unknown): boolean {
    for (let at = error; at instanceof Error; at = at.cause) {
        // A provider may pass on the words and not the class.
        if (at.name === "VaultKeyDeniedError" || at.message.includes("did not give the vault key")) {
            return true;
        }
    }

    return false;
}
