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
}

struct AskMain: View {
    let ask: HubAskModel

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
        }
        .hubSurface(.content)
    }
}
