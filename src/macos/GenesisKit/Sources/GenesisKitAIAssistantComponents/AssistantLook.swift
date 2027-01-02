// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/AssistantLook.swift at 2027-01-02T02:58:53+01:00 at commit hash 67987bd0001b972292c53a1e01119d1a3ecb638b
//
//  AssistantLook.swift
//
//  The look of the assistant as a value, and the way that it goes down to each view.
//

import SwiftUI

/// How the assistant looks. The app gives one value. The names are those that a dark app with glass needs, and the standard
/// values are the colours of the system, so an app that gives nothing follows light and dark and high contrast.
nonisolated public struct AssistantLook: Sendable {
    public struct Colors: Sendable {
        public var background = Color(nsColor: .windowBackgroundColor)
        public var surface = Color(nsColor: .controlBackgroundColor)
        public var surfaceElevated = Color(nsColor: .underPageBackgroundColor)
        public var accent = Color.accentColor
        public var accentSubtle = Color.accentColor.opacity(0.15)
        public var accentGlow = Color.accentColor.opacity(0.3)
        public var textPrimary = Color.primary
        public var textSecondary = Color.secondary
        public var textTertiary = Color(nsColor: .tertiaryLabelColor)
        public var textMuted = Color(nsColor: .quaternaryLabelColor)
        public var success = Color.green
        public var warning = Color.orange
        public var error = Color.red
        public var glassFill = Color(nsColor: .controlBackgroundColor)
        public var glassBorder = Color(nsColor: .separatorColor)
        public var glassHighlight = Color(nsColor: .separatorColor)
        /// The text in a field for several lines and on a button that does not stand out. Nil: the one of every other text.
        public var fieldText: Color?
        /// The small marks in a field that looks for something. Nil: the third one of the text.
        public var fieldMark: Color?
        /// Behind the word of a quiet button, and its line, both at a small strength. Nil: the color of the text.
        public var quietGround: Color?
        public init() {}
    }
    public struct Sizes: Sendable {
        public var display: CGFloat = 48, headline: CGFloat = 17, body: CGFloat = 14, caption: CGFloat = 12, mono: CGFloat = 13
        public var xxs: CGFloat = 2, xs: CGFloat = 4, sm: CGFloat = 8, md: CGFloat = 12, lg: CGFloat = 16, xl: CGFloat = 24, xxl: CGFloat = 32, xxxl: CGFloat = 48
        public init() {}
    }
    public struct Corners: Sendable {
        public var sm: CGFloat = 6, md: CGFloat = 10, lg: CGFloat = 14, xl: CGFloat = 20
        public init() {}
    }
    public enum Role: Sendable { case display, headline, body, caption, digits, mono }

    public var colors: Colors
    public var sizes = Sizes()
    public var corners = Corners()
    /// A card shows a long path in full, so that the person sees all of what a press opens. True: it folds one behind a link.
    public var foldsLongPaths = false
    /// True: sources of which none has a picture stand as compact rows. False: each has its card, as with a picture.
    public var rowsWithoutPicture = false
    /// Nil: the window follows the system.
    public var scheme: ColorScheme?
    public init(colors: Colors = Colors(), scheme: ColorScheme? = nil) { self.colors = colors; self.scheme = scheme }
    public static let standard = AssistantLook()

    /// Without a size and a weight it is the usual one of the role.
    public func font(_ role: Role, size: CGFloat? = nil, weight: Font.Weight? = nil) -> Font {
        let (standard, design, usual): (CGFloat, Font.Design, Font.Weight) = switch role {
        case .display: (sizes.display, .default, .semibold)
        case .headline: (sizes.headline, .default, .semibold)
        case .body: (sizes.body, .default, .regular)
        case .caption: (sizes.caption, .default, .medium)
        case .digits: (sizes.caption, .default, .medium)
        case .mono: (sizes.mono, .monospaced, .medium)
        }
        let font = Font.system(size: size ?? standard, weight: weight ?? usual, design: design)
        // Times and counts that stand in a column.
        return role == .digits ? font.monospacedDigit() : font
    }
}

private nonisolated struct LookKey: EnvironmentKey { static let defaultValue = AssistantLook.standard }
private nonisolated struct WordsKey: EnvironmentKey { static let defaultValue = AssistantWords.standard }
private nonisolated struct NowKey: EnvironmentKey { static let defaultValue: Date? = nil }

nonisolated extension EnvironmentValues {
    public var assistantLook: AssistantLook { get { self[LookKey.self] } set { self[LookKey.self] = newValue } }
    public var assistantWords: AssistantWords { get { self[WordsKey.self] } set { self[WordsKey.self] = newValue } }
    /// Not nil: the time stands still at it, as for a picture of a test.
    public var assistantNow: Date? { get { self[NowKey.self] } set { self[NowKey.self] = newValue } }
}

extension View {
    /// Set once, on the root of a window. A view that is drawn without it has the plain look and the plain words.
    public func assistant(look: AssistantLook, words: AssistantWords) -> some View {
        environment(\.assistantLook, look).environment(\.assistantWords, words)
    }
}
