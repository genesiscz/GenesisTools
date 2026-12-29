import SwiftUI

/// The rude words of the clip, one row for each: its bar as on the timeline, when it is said, and who decided. A click on the
/// bar turns it over.
struct RudeWordsSection: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.rudeWordsSection")
        if let audience = model.audience {
            let shown = audience.words.filter { audience.shows($0, trying: nil) }, said = shown.filter { !$0.isScream }
            if !shown.isEmpty {
                ToolSection("Rude words") {
                    if let offer = audience.offer { OfferedWord(model: model, offer: offer) }
                    // lint-rules-ignore: short list (the rude words of one clip)
                    ForEach(shown) { RudeRow(model: model, word: $0) }
                    let heard = said.filter { !$0.hidden }, hidden = said.filter(\.hidden)
                    HStack(spacing: 8) {
                        if heard.count > 1 { Button("Hide all \(heard.count)") { model.turn(heard, hidden: true) }.buttonStyle(.clipsKey(.plain, .panel, fills: true)) }
                        if hidden.count > 1 { Button("Hear all \(hidden.count)") { model.turn(hidden, hidden: false) }.buttonStyle(.clipsKey(.plain, .panel, fills: true)) }
                    }
                    .padding(.top, 4)
                } trailing: {
                    Button(audience.step(audience.level)?.title ?? "") { model.tool = .clip }.buttonStyle(.plain).instantTooltip("Who may watch the clip decides which words are hidden. Change it on the page of the clip")
                }
                if !said.isEmpty { HideHowSection(model: model) }
            }
        }
    }
}

/// He turned the same word over in three clips, so it is asked once whether that holds for good.
private struct OfferedWord: View {
    let model: ClipsWindowModel
    let offer: ClipsAudience.Offer
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.offeredWord")
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: offer.say).font(ClipsFont.strong(13)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button("Always") { model.learn(offer.text, rude: offer.rude, for: .streamer) }.buttonStyle(.clipsKey(.main))
                Button("No") { model.learn(offer.text, rude: nil, for: .streamer) }.buttonStyle(.clipsKey(.quiet)).instantTooltip("Nobody asks about this word again")
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolNames[.words].color.opacity(0.14), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.bottom, 4)
    }
}

private struct RudeRow: View {
    let model: ClipsWindowModel
    let word: ClipsRudeWord
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.rudeRow")
        let isChosen = model.chosenRude?.id == word.id
        HStack(spacing: 10) {
            Button { model.show(word.fromSec) } label: {
                Text(verbatim: ClipsTime.clock(word.fromSec)).font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.second)).frame(width: 32, height: 34, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain).instantTooltip("Go there")
            RudeBar(word: word, isChosen: isChosen) { model.turn(rude: word.id) }.layoutPriority(1)
            if let about { Text(verbatim: about).font(ClipsFont.read(12)).foregroundStyle(skin(.second)).lineLimit(1) }
            Spacer(minLength: 4)
            if word.by == .hand { Text("by you").font(ClipsFont.label(12)).foregroundStyle(skin(.second)).instantTooltip("It stays like this when the level changes") }
            Text(verbatim: word.isScream ? word.hidden ? "softer" : "loud" : word.hidden ? "hidden" : "heard").font(ClipsFont.label(12)).foregroundStyle(skin(word.hidden ? .text : .second))
            if !word.isScream {
                MenuButton(items: { more }) { Image(systemName: "ellipsis").font(.system(size: 12, weight: .bold)).foregroundStyle(skin(.second)).frame(width: 22, height: 28).contentShape(Rectangle()) }
                    .accessibilityLabel("More for \(word.name)")
            }
        }
        .frame(minHeight: 36)
    }

    private var about: String? { word.isScream ? "He screams" : word.text.isEmpty ? word.censored ? "YouTube left it out" : "Nobody speaks" : word.hidden ? word.text : nil }

    private var more: [MenuButtonItem] {
        let own: MenuButtonItem = .action("Hide Only This One in Another Way…") {
            model.choose(ItemRef(kind: ClipsKind.rude, id: word.id))
            model.mixes.isForOne = true
        }
        return [own] + (word.text.isEmpty ? [] : [.divider] + LearnedWord.items(model, word.text, isRude: word.level != nil))
    }
}

/// What a word is for good: the same choices beside a rude word and beside any other one.
@MainActor
enum LearnedWord {
    static func items(_ model: ClipsWindowModel, _ text: String, isRude: Bool) -> [MenuButtonItem] {
        let streamer = model.clip.value?.clip.streamer.map(model.streamerName)
        func one(_ title: String, _ scope: ClipsAPI.LearnWord.Scope) -> MenuButtonItem { .action(title) { model.learn(text, rude: !isRude, for: scope) } }
        return [.note(isRude ? "“\(text)” is not rude:" : "Always hide “\(text)”:")]
            + (streamer.map { [one("In Every Clip of \($0)", .streamer)] } ?? []) + [one("In Every Clip", .all)]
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
        let _ = RenderProbe.hit("clips.rudeBar")
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous), color = ToolNames[.words].color
        Button(action: act) {
            Text(verbatim: word.shown.isEmpty ? "•••" : word.shown).font(ClipsFont.name(13.5)).foregroundStyle(word.hidden ? skin(.ink) : skin(.text)).lineLimit(1)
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
        .instantTooltip(word.isScream ? word.hidden ? "Softer. Click makes it loud again" : "Loud. Click makes it softer" : word.hidden ? "Hidden. Click lets it be heard" : "Heard. Click hides it")
        .accessibilityLabel("\(word.name) at \(ClipsTime.clock(word.fromSec))")
        .accessibilityValue(word.isScream ? word.hidden ? "Softer" : "Loud" : word.hidden ? "Hidden" : "Heard")
        .accessibilityAddTraits(.isToggle)
    }
}
