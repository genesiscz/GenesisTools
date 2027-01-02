import AppKit
import SwiftUI

/// The mark of a level: its shape says which one, and it is filled only when a person said it.
struct LevelMark: View {
    let level: ClipsLevel
    var size: CGFloat = 11

    var body: some View {
        Image(systemName: level.level.symbol(filled: level.by == .person))
            .font(.system(size: size, weight: .bold))
            .foregroundStyle(level.level.tint)
            .accessibilityLabel(level.spoken)
    }
}

extension ClipsLevelName {
    var tint: Color {
        switch self {
        case .top: .orange
        case .good: .green
        case .mid: .blue
        case .low: .gray
        }
    }
}

/// How good the moment in front is: four keys with the letters 1 to 4. The guess of this Mac is an outline with its
/// sentence over the row, and what a person chose is filled. Its height is the same in every state.
struct LevelKeys: View {
    static let height: CGFloat = 52

    let shell: ShellModel
    let level: ClipsLevel?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.levelKeys")
        VStack(alignment: .leading, spacing: 4) {
            // Above the keys, because the hill of the stage reaches up behind them.
            Text(verbatim: level?.line ?? " ").font(ClipsFont.read(12)).foregroundStyle(skin(.second)).lineLimit(1)
                .modifier(TooltipWhen(text: level?.line))
            ViewThatFits(in: .horizontal) {
                row(letters: true)
                row(letters: false)
            }
        }
        .frame(height: Self.height, alignment: .top)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("How good it is")
    }

    /// Every word stays whole: a narrow stage takes the letters away, and a longer word gets the wider key.
    private func row(letters: Bool) -> some View {
        HStack(spacing: 6) {
            ForEach(ClipsLevelName.allCases, id: \.self) { name in key(name, letter: letters ? "\(name.digit)" : nil) }
        }
    }

    private func key(_ name: ClipsLevelName, letter: String?) -> some View {
        let isChosen = level?.level == name && level?.by == .person, isGuess = level?.level == name && level?.by == .finder
        // lint-rules-ignore: short list (four keys)
        return Button { shell.rate(name, goesOn: NSEvent.modifierFlags.contains(.shift)) } label: {
            KeyLabel(title: name.title, symbol: name.symbol(filled: isChosen), letter: letter).fixedSize()
        }
        .buttonStyle(.clipsKey(isChosen ? .main : .room, .small, fills: true))
        .overlay {
            if isGuess { RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(name.tint, lineWidth: 2.5).allowsHitTesting(false) }
        }
        .instantTooltip("\(isChosen ? "Take it back" : name.title) (\(name.digit)). With ⇧ (⇧\(name.digit)) it is given and the next moment comes")
        .accessibilityLabel(isGuess ? "\(name.title), the guess of this Mac" : name.title)
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }
}
