import SwiftUI

/// Text cut at a line limit that offers Show all while the cut hides words, and Show less after. Every view that cuts
/// a decision's question draws it with this (Martin, 2026-12-19: "most of the views even the smallest one should give
/// me ability to expand the full view (full height) of the decision"): the open card's title stopped at four lines,
/// the alert's at three, and nothing showed the rest.
struct WidgetFoldedText: View {
    let text: Text
    /// Nil draws every line and never offers Show all.
    let lines: Int?
    var identifier = "widget.folded"
    @State private var showsAll = false
    @State private var fullHeight: CGFloat = 0
    @State private var shownHeight: CGFloat = 0
    @GenReduceMotion private var reduceMotion

    /// The cut hides at least part of a line.
    static func cuts(full: CGFloat, shown: CGFloat) -> Bool { full > shown + 1 }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            text.lineLimit(showsAll ? nil : lines)
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { shownHeight = $0 }
                // The same text without a limit, measured and never drawn: the cut hides words when it is taller.
                .background(alignment: .topLeading) {
                    if lines != nil {
                        text.lineLimit(nil).fixedSize(horizontal: false, vertical: true).hidden()
                            .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { fullHeight = $0 }
                            .accessibilityHidden(true)
                    }
                }
            if lines != nil, showsAll || Self.cuts(full: fullHeight, shown: shownHeight) {
                Button {
                    let revealing = !showsAll
                    GenMotion.perform(expanding: revealing, reduceMotion: reduceMotion) { showsAll = revealing }
                } label: {
                    Text(showsAll ? "Show less" : "Show all").font(.system(size: 11, weight: .medium))
                        .foregroundColor(KitPalette.renamed)
                        .frame(minHeight: 20).contentShape(Rectangle())
                }
                .buttonStyle(.genHoverPlain())
                .accessibilityValue(showsAll ? "Expanded" : "Collapsed")
                .accessibilityIdentifier(identifier + ".toggle")
            }
        }
    }
}
