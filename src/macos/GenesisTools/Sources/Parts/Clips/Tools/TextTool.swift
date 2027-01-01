import SwiftUI

/// The texts of the clip. The hook over the first seconds is the first choice: a click on its tile opens the field for it.
struct TextPageOfClip: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.textPageOfClip")
        if model.isHookInHand, let detail = model.clip.value {
            ToolPage(.text, says: "The hook") {
                HookPart(model: model, detail: detail)
            } chosen: {
                HookIdeas(model: model, detail: detail)
                if let hook = model.hook, hook.state == .accepted, hook.apart != true { HookValues(model: model, hook: hook) }
                if let item = model.hookItem { ToolSection { ElementCopy(model: model, item: item).padding(.bottom, 7); Button("Every value of its look") { model.openHookLook(item) }.buttonStyle(.clipsKey(.plain, .panel, fills: true)).instantTooltip("Its font, its colours, its box and its moves. The hook is yours from then on") }.padding(.top, 2) }
            }
            .keys { Button("Other texts") { model.leaveHook() }.buttonStyle(.clipsKey(.paper)) }
            .modifier(ShelfReading(model: model, shelf: model.textShelf, notes: false))
        } else {
            LookPage(model.textShelf) { Button("Hook") { model.openHook() }.buttonStyle(.clipsKey(.paper)).instantTooltip("The words over the first seconds, so that people stay") } more: {
                if model.chosenText == nil { NothingChosen(model: model, tool: .text) }
            }
                .modifier(ShelfReading(model: model, shelf: model.textShelf, notes: false))
        }
    }
}

/// Notes: a plate with a name and a second line. Claude's finds stand under them.
struct NotesPage: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.notesPage")
        LookPage(model.noteShelf) { EmptyView() } more: { if model.chosenText == nil { NothingChosen(model: model, tool: .notes) } }.modifier(ShelfReading(model: model, shelf: model.noteShelf, notes: true))
    }
}

/// Keeps a shelf at the element that is chosen now.
private struct ShelfReading: ViewModifier {
    let model: ClipsWindowModel
    let shelf: ClipsShelf
    let notes: Bool

    func body(content: Content) -> some View {
        let item = model.chosenText.flatMap { item in model.textItems(notes: notes).contains(item) ? item : nil }
        content
            .task { if shelf.styles == nil { await shelf.library.load() } }
            // Its values change with each step, also with one that an undo or an agent made.
            .task(id: Read(item: item, undo: model.clip.value?.undo, redo: model.clip.value?.redo)) { shelf.read(item) }
    }

    private struct Read: Equatable { let item: ClipsItem?; let undo: String?; let redo: String? }
}

/// The controls of the effect that writes the hook: its place, its size, how it comes.
private struct HookValues: View {
    let model: ClipsWindowModel
    let hook: ClipsProposal

    var body: some View {
        let _ = RenderProbe.hit("clips.hookValues")
        let params = (hook.params ?? []).filter { $0.kind != .text && !model.waits($0, in: hook) }
        if !params.isEmpty { ToolSection("How it stands") { VStack(alignment: .leading, spacing: 9) { ForEach(params) { ParamControl(handle: model.handle($0, of: hook), labels: .above) } } } }
    }
}

/// Beside the clip: the texts or the notes in time order, the ways to add one, and the stream.
struct TextDesk: View {
    let model: ClipsWindowModel
    let isNotes: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.textDesk")
        let texts = model.textItems(notes: isNotes), word = isNotes ? "note" : "text"
        VStack(alignment: .leading, spacing: 0) {
            DeskHead(texts.isEmpty ? isNotes ? "No note yet" : "No text yet" : Plural.count(texts.count, word)) {
                Button { model.add(isNotes ? .note : .text) } label: { KeyLabel(title: isNotes ? "Note" : "Text", symbol: "plus") }.buttonStyle(.clipsKey(.room)).instantTooltip("At \(ClipsTime.clock(model.restSecond))")
            }
            // lint-rules-ignore: short list (the texts that a person put into one clip)
            ForEach(texts) { TextCard(model: model, item: $0, isNote: isNotes).padding(.top, 8) }
            if isNotes, let detail = model.clip.value, detail.transcript { ClipNotes(model: model, detail: detail).padding(.top, 18) }
            StreamPart(model: model).padding(.top, 18)
        }
        .padding(3)
        .padding(.bottom, 8)
    }
}

private struct TextCard: View {
    let model: ClipsWindowModel
    let item: ClipsItem
    let isNote: Bool
    @State private var picture: CGImage?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.textCard")
        let isHook = model.isHook(item), isChosen = model.isChosen(item) || isHook && model.isHookInHand, shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        HStack(spacing: 14) {
            Button { model.choose(text: item) } label: {
                HStack(spacing: 14) {
                    ZStack {
                        Color(red: 0.067, green: 0.067, blue: 0.078)
                        if let picture { Image(decorative: picture, scale: 1).resizable().aspectRatio(contentMode: .fill) }
                    }
                    .frame(width: 128, height: 54).clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    VStack(alignment: .leading, spacing: 3) {
                        Text(verbatim: item.title).font(ClipsFont.name(14.5)).foregroundStyle(skin(.text)).lineLimit(1)
                        Text(verbatim: "\(isHook ? "Hook" : isNote ? "Note" : "Text"), \(ClipsTime.fine(item.fromSec)) to \(ClipsTime.fine(item.toSec))").font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second)).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(isChosen ? .isSelected : [])
            if isChosen, !isHook {
                Button { model.duplicate(item) } label: { Image(systemName: "doc.on.doc.fill").font(.system(size: 12, weight: .bold)) }.buttonStyle(.clipsKey(.room)).instantTooltip("One more like it").accessibilityLabel("One more like it")
                Button { model.remove(item) } label: { Image(systemName: "trash.fill").font(.system(size: 12, weight: .bold)) }.buttonStyle(.clipsKey(.room)).instantTooltip("Take it out (⌫)").accessibilityLabel("Take it out")
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .background(Color.roomPlate, in: shape)
        .overlay { if isChosen { shape.strokeBorder(skin(.text), lineWidth: 2.5) } }
        .task(id: Seen(item: item, step: model.clip.value?.undo)) {
            // The part of the clip round the text, so that a person knows it by its look.
            await model.pictures(andLayouts: false, within: .seconds(3))
            guard !Task.isCancelled, let id = model.clipID, let box = item.box,
                  let answer = try? await model.backend.call(ClipsAPI.Still.self, .init(clipId: id, atSec: min(item.fromSec + 1, (item.fromSec + item.toSec) / 2), width: 540)),
                  let image = await ClipEdit.read(answer.path), !Task.isCancelled else { return }
            picture = Self.cut(image, round: box)
        }
    }

    private struct Seen: Equatable { let item: ClipsItem; let step: String? }

    private static func cut(_ image: CGImage, round box: ClipsBox) -> CGImage? {
        let size = CGSize(width: image.width, height: image.height), wide = max(0.3, box.width + 0.06) * size.width, high = max(wide * 54 / 128, (box.height + 0.02) * size.height), across = high * 128 / 54
        let middle = CGPoint(x: (box.x + box.width / 2) * size.width, y: (box.y + box.height / 2) * size.height)
        let frame = CGRect(x: min(max(0, middle.x - across / 2), max(0, size.width - across)), y: min(max(0, middle.y - high / 2), max(0, size.height - high)), width: across, height: high)
        return image.cropping(to: frame.intersection(CGRect(origin: .zero, size: size)))
    }
}

extension ClipsWindowModel {
    var textStart: String { "Your text" }
    /// A new note says what the clip knows.
    var noteStart: String {
        guard let clip = clip.value?.clip else { return "" }
        return ClipsDetail.Clip.noteStart(player: clip.streamer.map(streamerName), game: clip.game, title: clip.title)
    }

    /// The element that is the hook now, whoever wrote it.
    var hookItem: ClipsItem? {
        guard let hook = clip.value?.hook else { return nil }
        return items.first { $0.kind == "text" && abs($0.fromSec - hook.fromSec) < 0.05 && hook.text.hasPrefix($0.title.replacingOccurrences(of: "…", with: "")) }
    }

    func isHook(_ item: ClipsItem) -> Bool { hookItem?.id == item.id }

    /// The page of the texts shows the hook: it was opened, or its effect is chosen.
    var isHookInHand: Bool { wantsHook || proposal?.effect == Self.hookEffect }

    func openHook() {
        HubMainBusy.measure("clips.text.openHook")
        element = nil
        selectedProposal = nil
        wantsHook = true
        tool = .text
        // Only when it is not on the picture already: a page never moves the playhead for nothing.
        if let hook = clip.value?.hook, !player.isPlaying, !(hook.fromSec..<hook.toSec).contains(player.second) { show(hookSecond) }
    }

    func leaveHook() {
        saveHook()
        wantsHook = false
        selectedProposal = nil
    }

    func choose(text item: ClipsItem) {
        if isHook(item) { return openHook() }
        wantsHook = false
        choose(item.ref)
    }

    /// All values of a look need an element of the person's own, so an effect that writes the hook is taken apart first.
    func openHookLook(_ item: ClipsItem) {
        let id = item.id
        func open() {
            wantsHook = false
            selectedProposal = nil
            element = ItemRef(kind: "text", id: id)
        }
        guard let hook, hook.state == .accepted, hook.apart != true, item.by.who == .effect else { return open() }
        change("The Hook Is Yours", then: { [weak self] in
            await self?.itemsWork?.value
            open()
        }) { [backend] clip in try await backend.call(ClipsAPI.TakeApart.self, .init(clipId: clip, id: hook.id)) }
    }
}
