import Foundation

/// How large a text of a movie may be, as a share of the short side of the picture. src/utils/recording-editor/behind.ts
/// (textSizeMax) refuses more, so both editors ask here.
public enum TextSize {
    public static let least = 0.02

    public static func most(_ text: String, behindPerson: Bool) -> Double { behindPerson || isSticker(text) ? 0.4 : 0.15 }

    /// Whether a text is nothing but emoji: a sticker, and no line to read.
    public static func isSticker(_ text: String) -> Bool {
        text.contains { !$0.isWhitespace } && text.allSatisfy { sign in
            guard !sign.isWhitespace, let first = sign.unicodeScalars.first?.properties else { return true }
            return first.isEmojiPresentation || (first.isEmoji && sign.unicodeScalars.contains("\u{FE0F}"))
        }
    }
}
