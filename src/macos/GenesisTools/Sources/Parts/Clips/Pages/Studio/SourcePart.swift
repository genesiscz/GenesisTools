import SwiftUI

/// What the page says, under its sentence, and the keys that belong to it: put the right number in, say yes, add a page.
struct SourcePart: View {
    let model: StudioModel
    let row: StudioRow
    @Environment(\.clipsSkin) private var skin
    @State private var addsPage = false

    var body: some View {
        let _ = RenderProbe.hit("clips.sourcePart")
        VStack(alignment: .leading, spacing: 12) {
            if let heard = row.heard { voices(heard) }
            ForEach(row.proofs, id: \.self.quote) { quote($0) }
            if !row.fixes.isEmpty { fix } else {
                ForEach(row.problems.filter { row.heard == nil || $0 != StudioRow.otherWords }.prefix(3), id: \.self) { Text(verbatim: $0).font(ClipsFont.read(13)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true) }
                if row.sign == .read || row.sign == .proved || row.sign == .costs, !isSaid { ask }
            }
            if row.price != .free { CostPart(model: model, row: row) }
            if addsPage { PageForm(model: model, id: row.id) { addsPage = false } }
            FlowRow(gap: 8) { keys }
        }
    }

    private var isSaid: Bool { model.studio?.check.scenes.first { $0.scene == row.id && $0.say == row.say }?.yes != nil }

    /// The words that are read and the ones that are heard, one under the other, so that nobody says yes to one of them only.
    private func voices(_ heard: String) -> some View {
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 10, verticalSpacing: 5) {
            GridRow { name("Written"); words(row.say) }
            GridRow { name("Said"); words(heard) }
        }
        .accessibilityElement(children: .combine)
    }

    private func name(_ text: String) -> some View { Text(verbatim: text).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).gridColumnAlignment(.leading) }
    private func words(_ text: String) -> some View {
        Text(verbatim: text).font(ClipsFont.name(14)).foregroundStyle(skin(.text)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
    }

    private func quote(_ proof: StudioRow.Proof) -> some View {
        HStack(alignment: .top, spacing: 10) {
            RoundedRectangle(cornerRadius: 2).fill(skin(.third)).frame(width: 3)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: "“\(proof.quote)”").font(ClipsFont.read(13.5)).lineSpacing(3).foregroundStyle(skin(.text)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                Button { if let address = URL(string: proof.url) { NSWorkspace.shared.open(address) } } label: {
                    HStack(spacing: 4) {
                        Text(verbatim: proof.name).lineLimit(1).truncationMode(.middle)
                        Image(systemName: "arrow.up.right").font(.system(size: 9, weight: .bold))
                    }
                    .font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).contentShape(Rectangle())
                }
                .buttonStyle(.genHoverPlain())
                .instantTooltip("Open the page")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    /// The sentence as it would be, so that nobody clicks for words that he has not read.
    @ViewBuilder private var fix: some View {
        if let scene = model.studio?.video.scenes.first(where: { $0.id == row.id }) {
            let all = Array(row.fixes.prefix(3))
            if let only = all.first, all.count == 1 {
                let next = StudioRow.fixed(scene, only, model.language)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Then it says").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                    Text(verbatim: next.say).font(ClipsFont.name(14.5)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                    if let spoken = next.sayAs { Text(verbatim: "The voice: \(spoken)").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
                }
            }
        }
    }

    private var ask: some View {
        Text(verbatim: row.proofs.isEmpty ? "No page of this video says it. Say yes only when you know that it is right."
            : row.heard != nil ? "Your yes is for both, the written words and the ones that the voice says." : "Does the page say the same as the sentence? A post needs your yes once.")
            .font(ClipsFont.read(13)).lineSpacing(2).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var keys: some View {
        if row.price != .free, let photo = model.photos.first {
            Button("Use a photo, free") { model.show(photo: photo.id, in: row.id) }.buttonStyle(.clipsKey()).instantTooltip(photo.title)
        }
        if row.trouble?.canRepeat == true { Button("Again") { model.again(row.id) }.buttonStyle(.clipsKey()) }
        // One number: the large key puts it in. Several: here a person says which one.
        ForEach(row.fixes.prefix(3)) { fix in
            Button("Put \(StudioNumbers.written(fix.right, model.language)) in") { model.fix(row.id, fix) }.buttonStyle(.clipsKey(row.fixes.count > 1 ? .main : .plain))
        }
        if isSaid {
            Button("Take the yes back") { model.answer(row.id, false) }.buttonStyle(.clipsKey())
        } else {
            Button(row.fixes.isEmpty ? "It is right" : "It is right as it is") { model.answer(row.id, true) }
                .buttonStyle(.clipsKey(row.fixes.isEmpty && !addsPage && row.trouble == nil && row.heard == nil ? .main : .plain)).disabled(!model.can(ClipsAPI.StudioVerdict.name))
        }
        Button("Change the words") { model.edit(row.id) }.buttonStyle(.clipsKey())
        if model.canFindPictures { Button("Find a picture") { model.findPicture(row.id) }.buttonStyle(.clipsKey()) }
        if !model.takes(of: row.id).isEmpty { Button("Older takes") { model.showTakes(row.id) }.buttonStyle(.clipsKey()) }
        if model.canOrderPictures { Button("Let a service make it") { model.orderPicture(row.id) }.buttonStyle(.clipsKey()) }
        if row.fixes.isEmpty, !addsPage, model.can(ClipsAPI.StudioFact.name) { Button("Add a page") { addsPage = true }.buttonStyle(.clipsKey()) }
    }
}

/// The price of a picture, before anything is ordered, and the way that costs nothing.
private struct CostPart: View {
    let model: StudioModel
    let row: StudioRow
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.costPart")
        Text(verbatim: ["\(row.picture): \(row.price.words).", model.blocked.map { "\($0) Nothing is ordered. You raise it in a terminal: tools ai media limit <dollars>." }, "A drawing or a photo does it too."].compactMap { $0 }.joined(separator: " "))
            .font(ClipsFont.read(13)).monospacedDigit().foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
    }
}

/// A page and the words on it that say the sentence. The service loads the page and looks whether they stand there.
private struct PageForm: View {
    let model: StudioModel
    let id: String
    let close: () -> Void
    @Environment(\.clipsSkin) private var skin
    @State private var address = ""
    @State private var quote = ""
    @FocusState private var isFirst: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.pageForm")
        VStack(alignment: .leading, spacing: 8) {
            TextField("Link of the page", text: $address).focused($isFirst).modifier(TypedField(isTyping: isFirst))
            TextField("The words on the page that say it", text: $quote, axis: .vertical).lineLimit(2...5).modifier(TypedField(isTyping: false))
            if let failure = model.sourceFailure { Text(verbatim: failure).foregroundStyle(skin(.warning)).fixedSize(horizontal: false, vertical: true) }
            HStack(spacing: 8) {
                Button(model.isReadingSource ? "Reading the page" : "The page says it") { model.prove(id, url: address, quote: quote) }
                    .buttonStyle(.clipsKey(.main)).disabled(model.isReadingSource || URL(string: address)?.host == nil || quote.count < 20)
                Button("Leave it", action: close).buttonStyle(.clipsKey())
            }
        }
        .font(ClipsFont.read(13))
        .textFieldStyle(.plain)
        .foregroundStyle(skin(.text))
        .onExitCommand(perform: close)
        .onAppear { isFirst = true }
        .onChange(of: model.isReadingSource) { if !model.isReadingSource, model.sourceFailure == nil { close() } }
    }
}
