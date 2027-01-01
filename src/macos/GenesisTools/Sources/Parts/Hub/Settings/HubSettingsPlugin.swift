import GenesisKit

/// The hub in the feature settings window (Parts/Features): the hub window's preferences, and the PR activity banners
/// the daemon's `hub-pr-notify` task sends. Added by the executable (Sources/GenesisTools/Parts.swift); it knows no
/// other part.
@MainActor
package final class HubSettingsPlugin: FeatureSettingsPlugin {
    /// The PR activity page's data; a test passes its own.
    private let notify: HubNotifyStore
    /// The AI accounts page's data.
    private let accounts: AiAccountsStore

    /// The card "Rented GPU" of that page. Nil in a test of the rest.
    private let gpu: RentedGpuStore?

    package init() {
        notify = .shared
        accounts = .shared
        gpu = .shared
    }

    init(notify: HubNotifyStore, accounts: AiAccountsStore? = nil, gpu: RentedGpuStore? = nil) {
        self.notify = notify
        self.accounts = accounts ?? .shared
        self.gpu = gpu
    }

    package func install(in host: FeatureSettingsPluginHost) {
        // A running hub follows a change at once.
        host.register(section: HubSettingsPages.section())
        host.register(section: PRActivitySettingsPages.section(store: notify))
        // The hub's Usage mode draws with these (GenesisKit Usage/UsagePreferences.swift).
        host.register(section: UsageSettingsPages.section(extra: [AiAccountsSettingsPage.page(store: accounts, gpu: gpu)]))
    }

    /// The PR activity page reads `tools hub notify status` when it appears, and the AI accounts page its list; a
    /// snapshot of one waits for that.
    package func settingsReady(page: String?) -> Bool {
        switch page {
        case PRActivitySettingsPages.pageID: return notify.settled
        case UsageSettingsPages.accountsPageID: return accounts.settled && (gpu?.settled ?? true)
        default: return true
        }
    }
}
