import SwiftUI

/// The few values that a person changes most, right at the chosen thing. Everything else stands on the page of its tool.
struct QuickBar: View {
    let model: ClipsWindowModel
    let size: CGSize

    var body: some View {
        let _ = RenderProbe.hit("clips.quickBar")
        if !model.player.isPlaying, !model.showsSource, let place = model.quickPlace, model.edit.draft == nil {
            let box = HandleArea(CGRect(x: place.x * size.width, y: place.y * size.height, width: place.width * size.width, height: place.height * size.height), turn: model.chosenText?.turn(at: model.player.second) ?? 0).bounds
            // Over the thing, and under it where the clip ends.
            let over = box.minY - 52, y = Self.isOver(box) ? over : min(size.height - 48, box.maxY + 14)
            // A narrow clip has room for the values that are changed most; the page has the others.
            ViewThatFits(in: .horizontal) {
                QuickControls(model: model, room: .wide).fixedSize()
                QuickControls(model: model, room: .middle).fixedSize()
                QuickControls(model: model, room: .short).fixedSize()
                QuickControls(model: model, room: .tight).fixedSize()
            }
            .frame(width: size.width + 12)
            .offset(x: -6, y: y)
            .frame(maxHeight: .infinity, alignment: .top)
            .transition(.opacity)
        }
    }
}

extension QuickBar {
    /// The bar has room over a thing. The dot that turns the thing then stands under it.
    static func isOver(_ box: CGRect) -> Bool { box.minY - 52 > 8 }
}

/// `short`: the font has a long name, and its key shows its letters.
enum QuickRoom: Int { case tight, short, middle, wide }

private struct QuickControls: View {
    let model: ClipsWindowModel
    let room: QuickRoom

    var body: some View {
        let _ = RenderProbe.hit("clips.quickControls")
        if model.chosenLine != nil || model.proposal.map(model.tool) == .captions {
            CaptionBar(model: model, line: model.chosenLine, room: room)
        } else if let item = model.chosenText {
            TextBar(model: model, item: item, room: room)
        } else if let proposal = model.proposal, model.tool(of: proposal) != .check {
            EffectBar(model: model, proposal: proposal)
        }
    }
}

/// The white bar itself.
struct QuickPlate<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        let _ = RenderProbe.hit("clips.quickPlate")
        HStack(spacing: 1) { content }
            .font(ClipsFont.name(12.5))
            .foregroundStyle(QuickInk.ink)
            .padding(.horizontal, 5)
            .frame(height: 38)
            .background(RoundedRectangle(cornerRadius: 13, style: .continuous).fill(.white).shadow(color: .black.opacity(0.42), radius: 9, y: 5))
            .lightField()
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Quick values")
    }
}

enum QuickInk { static let ink = Color(red: 0.067, green: 0.067, blue: 0.067) }

/// A key of the bar: words or a sign, with a ground under the pointer.
struct QuickKeyStyle: ButtonStyle {
    var isHot = false

    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration, isHot: isHot) }

    private struct Face: View {
        let configuration: Configuration
        let isHot: Bool
        @State private var isPointed = false
        @Environment(\.isEnabled) private var isEnabled

        var body: some View {
            configuration.label.lineLimit(1).padding(.horizontal, 7).frame(minWidth: 26).frame(height: 28)
                .background(QuickInk.ink.opacity(configuration.isPressed ? 0.18 : isPointed ? 0.12 : isHot ? 0.08 : 0), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .opacity(isEnabled ? 1 : 0.4)
                .contentShape(Rectangle())
                .onHover { isPointed = $0 }
        }
    }
}

struct QuickLine: View { var body: some View { QuickInk.ink.opacity(0.14).frame(width: 1, height: 19).padding(.horizontal, 3) } }

private struct QuickSign: View {
    let symbol: String
    let help: String
    let act: () -> Void

    var body: some View {
        Button(action: act) { Image(systemName: symbol).font(.system(size: 13, weight: .bold)) }.buttonStyle(QuickKeyStyle()).instantTooltip(help).accessibilityLabel(help)
    }
}

/// Who gets the look of a text.
private struct QuickCopy: View {
    let model: ClipsWindowModel
    let item: ClipsItem
    @State private var isOpen = false

    var body: some View {
        let _ = RenderProbe.hit("clips.quickCopy")
        QuickSign(symbol: "paintbrush.fill", help: "Copy its look to others") {
            HubMainBusy.measure("clips.quick.copySheet")
            isOpen = true
        }
            .popover(isPresented: $isOpen, arrowEdge: .bottom) { model.copyPanel(for: item) { isOpen = false }.popoverFace() }
    }
}

/// Smaller, the value, larger. Each press is one step of Undo.
struct QuickNumber: View {
    let title: String
    let number: InspectorRow.Number
    /// How much one press changes: the step of a slider is too small for a press.
    let by: Double

    var body: some View {
        let _ = RenderProbe.hit("clips.quickNumber")
        HStack(spacing: 0) {
            press("minus", "Smaller", -by)
            Text(verbatim: number.words(number.value)).monospacedDigit().frame(minWidth: 26).accessibilityLabel("\(title), \(number.words(number.value))")
            press("plus", "Larger", by)
        }
    }

    private func press(_ symbol: String, _ words: String, _ change: Double) -> some View {
        let next = number.fitted(number.value + change)
        return Button { number.settle?(next) } label: { Image(systemName: symbol).font(.system(size: 10.5, weight: .heavy)) }.buttonStyle(QuickKeyStyle()).disabled(next == number.value).instantTooltip("\(title): \(words.lowercased())").accessibilityLabel("\(title), \(words.lowercased())")
    }
}

/// The colour of the letters: the ones of this clip and the usual ones.
private struct QuickColor: View {
    let shelf: any StyleShelf
    @State private var isOpen = false

    var body: some View {
        let _ = RenderProbe.hit("clips.quickColor")
        let now = shelf.look?["fill.color"]?.text
        Button {
            HubMainBusy.measure("clips.quick.colorSheet")
            isOpen = true
        } label: { RoundedRectangle(cornerRadius: 7, style: .continuous).fill(HexColor.color(now ?? "#FFFFFF")).frame(width: 20, height: 20).overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(.black.opacity(0.24), lineWidth: 1.5)) }
            .buttonStyle(QuickKeyStyle())
            .instantTooltip("Colour of the letters")
            .accessibilityLabel("Colour of the letters")
            .popover(isPresented: $isOpen, arrowEdge: .bottom) {
                LazyVGrid(columns: Array(repeating: GridItem(.fixed(30), spacing: 8), count: 5), spacing: 8) {
                    ForEach((shelf.colors + ["#FFFFFF", "#FFE81A", "#FF4B33", "#5CE1FF", "#4FD394", "#FF86BB", "#B49CFF", "#FF8242", "#111111"]).reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }.prefix(10), id: \.self) { hex in
                        Button { pick(hex) } label: { RoundedRectangle(cornerRadius: 9, style: .continuous).fill(HexColor.color(hex)).frame(width: 30, height: 30).overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(.primary.opacity(hex == now ? 0.9 : 0.2), lineWidth: hex == now ? 2.5 : 1)) }.buttonStyle(.plain).accessibilityLabel(hex)
                    }
                }
                .padding(12)
                .popoverFace()
            }
    }

    private func pick(_ hex: String) {
        isOpen = false
        guard let look = shelf.look else { return }
        shelf.change(LookChange(path: "fill.color", value: .text(hex), look: look.setting("fill.color", to: .text(hex)).setting("fill.to", to: nil), name: "Colour of the letters", isHeld: false))
    }
}

private struct CaptionBar: View {
    let model: ClipsWindowModel
    let line: ClipsItem?
    let room: QuickRoom

    var body: some View {
        let _ = RenderProbe.hit("clips.captionBar")
        let shelf = model.captionShelf, isLine = shelf.scope == CaptionsShelf.line
        QuickPlate {
            if room != .tight {
                LookQuickFont(shelf, style: QuickKeyStyle(isHot: true), isShort: room == .short)
                QuickLine()
            }
            if case .number(let number)? = shelf.rows(.size).first?.control { QuickNumber(title: "Size", number: number, by: isLine ? 0.005 : 0.05) }
            QuickLine()
            QuickColor(shelf: shelf)
            if room == .wide { LookQuickMove(shelf, style: QuickKeyStyle()) }
            QuickMore(items: more(shelf, isLine))
        }
    }
}

extension CaptionBar {
    /// For whom the values are, another style, and what only one line has.
    private func more(_ shelf: CaptionsShelf, _ isLine: Bool) -> [MenuButtonItem] {
        let styles = (shelf.styles ?? []).map { style in MenuButtonItem.action(style.title, checked: style.id == shelf.chosenStyle?.id) { shelf.choose(style) } }
        guard let line else { return [.submenu("Style", styles)] }
        return [.action("For all lines", checked: !isLine) { shelf.scope = CaptionsShelf.all }, .action("For this line", checked: isLine) { shelf.scope = CaptionsShelf.line }, .divider,
                .submenu("Style", styles), .action("Correct the Words") { model.correct(line) }, .divider, .action("Take This Line Out") { model.remove(line) }]
    }
}

/// What does not fit beside the values.
private struct QuickMore: View {
    let items: [MenuButtonItem]

    var body: some View {
        let _ = RenderProbe.hit("clips.quickMore")
        MenuButton(style: QuickKeyStyle(), items: { items }) { Image(systemName: "ellipsis").font(.system(size: 13, weight: .bold)) }.instantTooltip("More").accessibilityLabel("More")
    }
}

private struct TextBar: View {
    let model: ClipsWindowModel
    let item: ClipsItem
    let room: QuickRoom

    var body: some View {
        let _ = RenderProbe.hit("clips.textBar")
        let isNote = model.element?.kind == ClipsKind.note, shelf = isNote ? model.noteShelf : model.textShelf
        QuickPlate {
            if room != .tight {
                LookQuickFont(shelf, style: QuickKeyStyle(isHot: true), isShort: room == .short)
                QuickLine()
            }
            if case .number(let number)? = shelf.rows(.size).first?.control { QuickNumber(title: "Size", number: number, by: 0.005) }
            QuickLine()
            QuickColor(shelf: shelf)
            if room == .wide { LookQuickMove(shelf, style: QuickKeyStyle()) }
            QuickCopy(model: model, item: item)
            QuickSign(symbol: "trash.fill", help: "Take it out (⌫)") { model.remove(item) }
        }
    }
}

/// An effect: the first number that it has, and the ways to take it apart or out.
private struct EffectBar: View {
    let model: ClipsWindowModel
    let proposal: ClipsProposal

    var body: some View {
        let _ = RenderProbe.hit("clips.effectBar")
        let params = (proposal.params ?? []).filter { !model.waits($0, in: proposal) }, isLayout = proposal.isLayoutInClip, isIn = model.isIn(proposal)
        QuickPlate {
            Text(verbatim: model.tool(of: proposal) == .text ? "Hook" : model.title(ofEffect: proposal.effect)).lineLimit(1).frame(maxWidth: 120, alignment: .leading).fixedSize(horizontal: true, vertical: false).padding(.horizontal, 8)
            if let param = params.first(where: { $0.part == .size }) ?? params.first(where: { $0.kind == .number }), case .number(let number) = model.row(param, of: proposal).control {
                QuickLine()
                QuickNumber(title: param.label, number: number, by: max(param.step ?? 0, (param.range.upperBound - param.range.lowerBound) / 16))
            }
            QuickLine()
            if isIn {
                if !isLayout, model.tool(of: proposal) == .effects { QuickSign(symbol: "square.stack.3d.up.fill", help: "Take it apart: its parts become yours") { model.takeApart(proposal) } }
                if !isLayout { QuickSign(symbol: "trash.fill", help: "Take it out (⌫)") { model.set(proposal, on: false) } }
            } else {
                Button("Put it in") { _ = model.putIn() }.buttonStyle(QuickKeyStyle(isHot: true)).instantTooltip("Return")
                QuickSign(symbol: "xmark", help: "Not in this clip (⌫)") { model.decide(proposal: proposal.id, accept: false) }
            }
        }
    }
}

extension ClipsWindowModel {
    /// The chosen text or note of the person.
    var chosenText: ClipsItem? {
        // The hook has a page of its own, and on the picture it is a text like the others.
        if element == nil, isHookInHand, let hook = hookItem, hook.by.who != .effect { return hook }
        return element.flatMap { ["text", ClipsKind.note].contains($0.kind) ? item($0.id) : nil }
    }

    /// Where the chosen thing stands on the clip at this second; nil when it does not.
    var quickPlace: ClipsBox? {
        let second = player.second
        if let item = chosenText { return item.holds(second) ? item.box(at: second) : nil }
        // The box of a line of captions comes from the effect that writes them.
        if chosenLine != nil { return clip.value?.captions.flatMap { captions in marks.first { $0.proposal == captions.id }?.box } }
        guard let proposal, tool(of: proposal) != .layout else { return nil }
        return marks.first { $0.proposal == proposal.id }?.box
    }

    /// The words of a caption line are corrected where they are said, so that every effect that shows them has the right ones.
    func correct(_ line: ClipsItem) {
        guard let word = clip.value?.words?.first(where: { $0.toSec > line.fromSec + 0.02 }) else { return }
        choose(ItemRef(kind: ClipsKind.word, id: String(word.index)))
        typesWord = true
    }
}
