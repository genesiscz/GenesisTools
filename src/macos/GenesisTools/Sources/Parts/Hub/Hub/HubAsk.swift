import GenesisKit
import SwiftUI

/// The Ask mode: one question over the owner's notes, work items, agent sessions, meetings, mail and Teams. The kit's
/// model holds the question and what it found, so both stay while another mode is on screen.
@MainActor
final class HubAskModel {
    let page: BrainAskModel

    init(source: BrainSource? = nil) {
        page = BrainAskModel(source: source)
    }
}

extension HubAskModel: HubModeModel {
    var navSelection: String? { HubModel.wholeList }
    func navTitle(selection: String) -> String { "Ask" }
    var showsTitlebarHeader: Bool { true }
    func reload() { Task { await page.loadSidebar() } }

    /// The item behind a work passage's link (`…/item/w_…` of the work web on this Mac). That web page answers only
    /// while the dashboard runs, and the hub shows the item itself.
    nonisolated static func workItem(_ url: URL) -> String? {
        guard ["127.0.0.1", "localhost"].contains(url.host), url.pathComponents.count == 3,
              url.pathComponents[1] == "item" else { return nil }
        return url.lastPathComponent
    }
}

struct AskMain: View {
    let ask: HubAskModel
    /// Shows an item in the Work mode.
    let openItem: (String) -> Void

    var body: some View {
        VStack(spacing: 0) {
            TitlebarHeader {
                HStack(spacing: 10) {
                    Image(systemName: "questionmark.bubble").foregroundColor(ReviewPalette.renamed)
                        .accessibilityHidden(true)
                    Text("Ask").font(.system(size: 14, weight: .semibold))
                    Spacer(minLength: 0)
                }
                .titlebarLabel()
            }
            BrainAskView(model: ask.page)
                .environment(\.openURL, OpenURLAction { url in
                    guard let ref = HubAskModel.workItem(url) else { return .systemAction }
                    openItem(ref)
                    return .handled
                })
        }
        .hubSurface(.content)
    }
}
