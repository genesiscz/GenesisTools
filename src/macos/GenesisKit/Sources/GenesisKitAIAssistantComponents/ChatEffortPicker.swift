// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatEffortPicker.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatEffortPicker.swift
//
//  How hard the model may think, from light to heavy.
//

import SwiftUI

/// The words of a service for its levels, as a person reads them.
nonisolated public enum EffortWords {
    private static let none: Set<String> = ["off", "none"]

    public static func word(_ level: String) -> String {
        switch level.lowercased() {
        case "off", "none": String(localized: "Off")
        case "low": String(localized: "Low")
        case "medium": String(localized: "Medium")
        case "high": String(localized: "High")
        case "xhigh": String(localized: "Extra high")
        case "max": String(localized: "Max")
        default: level.prefix(1).uppercased() + level.dropFirst()
        }
    }

    /// Three to five bars, more of them filled for more thought. Off fills none.
    public static func bars(_ level: String, in levels: [String]) -> (filled: Int, total: Int) {
        let thinking = levels.filter { !none.contains($0.lowercased()) }
        let total = min(max(thinking.count, 3), 5)
        guard let index = thinking.firstIndex(of: level) else { return (0, total) }
        return (Int((Double((index + 1) * total) / Double(thinking.count)).rounded(.up)), total)
    }

    /// The one after `level`, and the lightest after the heaviest.
    public static func next(after level: String?, in levels: [String]) -> String? {
        guard !levels.isEmpty else { return nil }
        let at = level.flatMap(levels.firstIndex(of:))
        return levels[at.map { ($0 + 1) % levels.count } ?? 0]
    }
}

public struct EffortBars: View {
    @Environment(\.assistantLook) private var look
    public let filled: Int
    public let total: Int

    public init(filled: Int, total: Int) {
        self.filled = filled
        self.total = total
    }

    public var body: some View {
        HStack(alignment: .bottom, spacing: 2) {
            ForEach(0..<total, id: \.self) { index in
                RoundedRectangle(cornerRadius: 1)
                    .fill(index < filled ? look.colors.accent : look.colors.textMuted.opacity(0.88))
                    .frame(width: 3, height: 5 + CGFloat(index) * 2)
            }
        }
        .frame(height: 13, alignment: .bottom)
        .accessibilityHidden(true)
    }
}

public struct ChatEffortPicker: View {
    @Environment(\.assistantLook) private var look
    public let levels: [String]
    public let standard: String?
    /// What answers now: the chosen level, else the standard one.
    public let current: String?
    /// Nil takes the standard level.
    public let choose: (String?) -> Void

    @State private var marked: String?
    @FocusState private var focused: Bool

    public static let width: CGFloat = 240

    public init(levels: [String], standard: String?, current: String?, choose: @escaping (String?) -> Void) {
        self.levels = levels
        self.standard = standard
        self.current = current
        self.choose = choose
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.xxs) {
            ForEach(levels, id: \.self) { row($0) }
            Divider().overlay(look.colors.glassBorder).padding(.vertical, look.sizes.xs)
            Text("More thinking takes longer and uses more tokens.")
                .font(look.font(.caption, size: 11, weight: .regular))
                .foregroundColor(look.colors.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, look.sizes.sm)
        }
        .padding(look.sizes.sm)
        .frame(width: Self.width)
        .background(look.colors.surface)
        .focusable()
        .focused($focused)
        .focusEffectDisabled()
        .onKeyPress(.downArrow) { move(1) }
        .onKeyPress(.upArrow) { move(-1) }
        .onKeyPress(.return) {
            if let marked { take(marked) }
            return .handled
        }
        .onAppear {
            marked = current
            focused = true
        }
    }

    private func take(_ level: String) { choose(level == standard ? nil : level) }

    private func move(_ step: Int) -> KeyPress.Result {
        let at = marked.flatMap(levels.firstIndex(of:)) ?? (step > 0 ? -1 : levels.count)
        marked = levels[min(max(at + step, 0), levels.count - 1)]
        return .handled
    }

    private func row(_ level: String) -> some View {
        let bars = EffortWords.bars(level, in: levels)
        return Button { take(level) } label: {
            HStack(spacing: look.sizes.sm) {
                Image(systemName: "checkmark")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundColor(look.colors.accent)
                    .frame(width: 16)
                    .opacity(level == current ? 1 : 0)
                EffortBars(filled: bars.filled, total: bars.total)
                    .frame(width: 24, alignment: .leading)
                Text(verbatim: EffortWords.word(level))
                    .font(look.font(.body, size: 13))
                    .foregroundColor(look.colors.textPrimary)
                Spacer(minLength: look.sizes.sm)
                if level == standard {
                    Text("Standard")
                        .font(look.font(.caption, size: 11, weight: .regular))
                        .foregroundColor(look.colors.textTertiary)
                }
            }
            .padding(.horizontal, look.sizes.sm)
            .frame(height: 28)
            .background(marked == level ? look.colors.accentSubtle : Color.clear,
                        in: RoundedRectangle(cornerRadius: look.corners.sm))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { if $0 { marked = level } }
        .accessibilityLabel(level == standard
                            ? String(localized: "\(EffortWords.word(level)), standard") : EffortWords.word(level))
        .accessibilityAddTraits(level == current ? .isSelected : [])
    }
}
