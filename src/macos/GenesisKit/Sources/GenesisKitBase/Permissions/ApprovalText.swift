import AppKit
import SwiftUI

/// A long text that a request is about ("The text that is sent"): closed at first, read only when the person opens it.
public struct ApprovalText {
    public let title: String
    /// "about 20 words", said on the closed part.
    public let size: String
    /// The whole text, or nil when it is gone.
    public let load: () -> String?

    public init(title: String, size: String, load: @escaping () -> String?) {
        self.title = title
        self.size = size
        self.load = load
    }

    /// What the open part shows when the text cannot be read.
    static let gone = "The text is no longer there: the question ended."
}

/// The opened text: monospaced, selectable, in its own scroll area, with a button that copies all of it. An AppKit text
/// view, because a text of 100 kB in a SwiftUI `Text` stalls the window.
struct ApprovalTextArea: View {
    let text: String
    let identifier: String

    static let tallest: CGFloat = 200
    private static let lineHeight: CGFloat = 14

    /// As tall as the text needs, up to `tallest`; about 70 characters fit a line.
    static func height(of text: String) -> CGFloat {
        var lines = 0
        for line in text.prefix(4000).split(separator: "\n", omittingEmptySubsequences: false) {
            lines += max(1, (line.count + 69) / 70)
        }
        return min(tallest, CGFloat(lines) * lineHeight + 14)
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            ApprovalTextScroll(text: text)
                .frame(height: Self.height(of: text))
                .background(Color.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Color.primary.opacity(0.09)))
                .accessibilityIdentifier("\(identifier)-text-area")
            Button("Copy") {
                Clipboard.copy(text, what: "the text")
            }
            .controlSize(.small)
            .accessibilityIdentifier("\(identifier)-text-copy")
        }
    }
}

private struct ApprovalTextScroll: NSViewRepresentable {
    let text: String

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        if let view = scroll.documentView as? NSTextView {
            view.isEditable = false
            view.isSelectable = true
            view.isRichText = false
            view.drawsBackground = false
            view.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
            view.textColor = .labelColor
            view.textContainerInset = NSSize(width: 4, height: 6)
            view.string = text
        }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        if let view = scroll.documentView as? NSTextView, view.string != text {
            view.string = text
        }
    }
}
