import SwiftUI

/// The rude words of the clip, one row for each: its bar as on the timeline, when it is said, and who decided. A click on the
/// bar turns it over.
struct RudeWordsSection: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        if let audience = model.audience, !audience.words.isEmpty {
            ToolSection("Rude words") {
                // lint-rules-ignore: short list (the rude words of one clip)
                ForEach(audience.words) { RudeRow(model: model, word: $0) }
                let heard = audience.words.filter { !$0.hidden }, hidden = audience.words.filter(\.hidden)
                HStack(spacing: 8) {
                    if heard.count > 1 { Button("Hide all \(heard.count)") { model.turn(heard, hidden: true) }.buttonStyle(.clipsKey(.plain, .panel, fills: true)) }
                    if hidden.count > 1 { Button("Hear all \(hidden.count)") { model.turn(hidden, hidden: false) }.buttonStyle(.clipsKey(.plain, .panel, fills: true)) }
                }
                .padding(.top, 4)
            } trailing: {
                Button(audience.step(audience.level)?.title ?? "") { model.tool = .clip }.buttonStyle(.plain).instantTooltip("Who may watch the clip decides which words are hidden. Change it on the page of the clip")
            }
        }
    }
}

private struct RudeRow: View {
    let model: ClipsWindowModel
    let word: ClipsRudeWord
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let isChosen = model.element == ItemRef(kind: ClipsKind.rude, id: word.id)
        HStack(spacing: 10) {
            Button { model.show(word.fromSec) } label: {
                Text(verbatim: ClipsTime.clock(word.fromSec)).font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.second)).frame(width: 32, height: 34, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain).instantTooltip("Go there")
            RudeBar(word: word, isChosen: isChosen) { model.turn(rude: word.id) }
            if word.text.isEmpty { Text(word.censored ? "YouTube left it out" : "Nobody speaks").font(ClipsFont.read(12)).foregroundStyle(skin(.second)).lineLimit(1) }
            Spacer(minLength: 4)
            if word.by == .hand { Text("by you").font(ClipsFont.label(12)).foregroundStyle(skin(.second)).instantTooltip("It stays like this when the level changes") }
            Text(word.hidden ? "hidden" : "heard").font(ClipsFont.label(12)).foregroundStyle(skin(word.hidden ? .text : .second))
        }
        .frame(minHeight: 36)
    }
}

/// The bar of one word, as it stands on the timeline: full when it is hidden, hollow when it is heard.
struct RudeBar: View {
    let word: ClipsRudeWord
    let isChosen: Bool
    let act: () -> Void
    @State private var isPointed = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous), color = ToolNames[.words].color
        Button(action: act) {
            Text(verbatim: word.reads.isEmpty ? "•••" : word.reads).font(ClipsFont.name(13.5)).foregroundStyle(word.hidden ? skin(.ink) : skin(.text)).lineLimit(1)
                .padding(.horizontal, 10).frame(minWidth: 44).frame(height: 27)
                .background {
                    if word.hidden {
                        shape.fill(color).overlay(shape.fill(.black.opacity(0.3))).offset(y: 2)
                        shape.fill(color)
                    } else {
                        shape.fill(color.opacity(isPointed ? 0.22 : 0.08))
                        shape.strokeBorder(color, lineWidth: 2)
                    }
                }
                .overlay { if isChosen { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(skin(.text), lineWidth: 2).padding(-4) } }
                .contentShape(Rectangle().inset(by: -4))
        }
        .buttonStyle(CardPress())
        .onHover { isPointed = $0 }
        .instantTooltip(word.hidden ? "Hidden. Click lets it be heard" : "Heard. Click hides it")
        .accessibilityLabel("\(word.name) at \(ClipsTime.clock(word.fromSec))")
        .accessibilityValue(word.hidden ? "Hidden" : "Heard")
        .accessibilityAddTraits(.isToggle)
    }
}
