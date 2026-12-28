import SwiftUI

/// The page of one clip: the shell of an editor that is made of tools, with the tools of a clip in it. The clip stands at the
/// right as high as the window allows, and the stream beside it; what is chosen in either of them opens its tool.
struct WorkPane<Foot: View>: View {
    let model: ClipsWindowModel
    let back: () -> Void
    /// What just happened. It stands over the foot of the timeline, where no key is.
    @ViewBuilder let foot: Foot
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        if case .failed(let failure) = model.clip {
            PaneMessage(title: "The clip could not be read", detail: failure.sentence, symbol: "exclamationmark.triangle", button: "Try again") { model.retry() }
                .overlay(alignment: .topLeading) { BackKey(back: back).padding(.leading, 96).padding(.top, 12) }
        } else {
            ToolShell(model.toolTable, open: model.tool, context: model.context, shape: model.stageShape, room: skin(model.around?.card()?.reason ?? .other, .room), timelineHeight: TimelineLayout.height(window:)) { place in
                EditorHead(model: model, isSmall: place.isSmall, back: back)
            } stage: {
                EditorStage(model: model)
            } start: {
                StreamDesk(model: model)
            } keys: {
                EditorKeys(model: model)
            } timeline: { _ in
                TimelinePane(model: model).padding(.bottom, 6)
            }
            .overlay(alignment: .bottomTrailing) { foot }
            .environment(\.editorSkin, .cutout)
        }
    }
}

extension WorkPane where Foot == EmptyView {
    init(model: ClipsWindowModel) { self.init(model: model, back: {}) { EmptyView() } }
}

private struct BackKey: View {
    let back: () -> Void

    var body: some View {
        Button(action: back) { Image(systemName: "chevron.left").font(.system(size: 13, weight: .bold)).frame(width: 12) }.buttonStyle(.clipsKey(.room)).instantTooltip("Back (Esc)").accessibilityLabel("Back")
    }
}

/// The way back, the name of the clip, the last step, and the one thing that comes next: keep it, or post it.
private struct EditorHead: View {
    let model: ClipsWindowModel
    let isSmall: Bool
    let back: () -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            BackKey(back: back)
            Text(verbatim: model.clip.value?.clip.title ?? model.around?.card()?.title ?? "Clip").font(.system(size: isSmall ? 14.5 : 18.5, weight: .heavy, design: .rounded)).tracking(-0.3).foregroundStyle(skin(.text))
                .lineLimit(2).minimumScaleFactor(0.85).lineSpacing(-1).frame(maxWidth: .infinity, minHeight: 32, alignment: .leading).padding(.leading, 3).accessibilityAddTraits(.isHeader)
                .instantTooltip([model.clip.value?.clip.streamer.map(model.streamerName), model.playsWords].compactMap { $0 }.joined(separator: ", "))
            Button { model.undo() } label: { Image(systemName: "arrow.uturn.backward").font(.system(size: 13, weight: .bold)).frame(width: 12) }.buttonStyle(.clipsKey(.room)).disabled(model.undoTitle == nil).instantTooltip(model.undoTitle ?? "Nothing to undo").accessibilityLabel("Undo")
            if !isSmall || model.redoTitle != nil {
                Button { model.redo() } label: { Image(systemName: "arrow.uturn.forward").font(.system(size: 13, weight: .bold)).frame(width: 12) }.buttonStyle(.clipsKey(.room)).disabled(model.redoTitle == nil).instantTooltip(model.redoTitle ?? "Nothing to redo").accessibilityLabel("Redo")
            }
            next
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var next: some View {
        switch model.around?.card()?.stage {
        case .new?:
            Button { model.decide(clip: .dropped) } label: { KeyLabel(title: "Drop", letter: "D") }.buttonStyle(.clipsKey(.room)).instantTooltip("Drop this clip")
            Button { model.decide(clip: .kept) } label: { KeyLabel(title: "Keep", letter: "A") }.buttonStyle(.clipsKey(.main)).instantTooltip("Keep this clip")
        case .dropped?:
            Button { model.decide(clip: .dropped) } label: { KeyLabel(title: "Dropped", symbol: "checkmark") }.buttonStyle(.clipsKey(.room)).instantTooltip("Take that back")
            Button { model.decide(clip: .kept) } label: { KeyLabel(title: "Keep", letter: "A") }.buttonStyle(.clipsKey(.main))
        case let stage:
            Button("Export") { model.export() }.buttonStyle(.clipsKey(.room)).instantTooltip("Export the clip (⌘E)")
            Button(stage == .out ? "Post again" : "Post") { model.publish() }.buttonStyle(.clipsKey(.main)).instantTooltip("Look at the post, then send it (⌘P)")
        }
    }
}

extension ClipsWindowModel {
    /// The width of the clip over its height.
    var stageShape: CGFloat { 9.0 / 16 }

    /// The wide source plays in front of the desk: a person says where his camera stands, or which thing to follow.
    var showsSource: Bool { preview.picture == .source || showsWebcam || isPointing }

    /// What the window around the editor knows of the open clip, and what it does with the answer of a person.
    struct Around {
        let card: @MainActor () -> ClipCard?
        let decide: @MainActor (ClipCard.Stage) -> Void
    }

    /// A and D. The same key again takes the answer back.
    func decide(clip next: ClipCard.Stage) {
        guard let around, let card = around.card(), card.stage == .new || card.stage == .kept || card.stage == .dropped else { return }
        // A second A never takes a keep away; Undo does.
        if card.stage == next, next == .kept { return }
        around.decide(card.stage == next ? .new : next)
    }

    /// Return: the chosen idea goes into the clip.
    func putIn() -> Bool {
        guard let proposal, !isIn(proposal) || variant(of: proposal) != proposal.variant, !Self.warnings.contains(proposal.effect) else { return false }
        decide(proposal: proposal.id, accept: true)
        return true
    }

    /// The effects of this clip that are no layout, no captions and no hook: those have tools of their own.
    var blocks: [ClipsProposal] {
        (clip.value?.proposals ?? []).filter { $0.state != .dropped && tool(of: $0) == .effects }.sorted { $0.atSec < $1.atSec }
    }

    /// The ideas that a person did not want; one click brings each of them back.
    var refused: [ClipsProposal] { (clip.value?.proposals ?? []).filter { $0.state == .dropped && tool(of: $0) == .effects } }

    var warned: [ClipsProposal] { (clip.value?.proposals ?? []).filter { $0.state != .dropped && Self.warnings.contains($0.effect) } }

    /// The sound of the movie itself when it was read, else the one of the card.
    func sound(of card: ClipCard?) -> [Double] {
        media.prepareHill()
        return media.sound.loaded && !media.hill.isEmpty ? media.hill : Hill.smooth(card?.sound ?? [], 2)
    }
}
