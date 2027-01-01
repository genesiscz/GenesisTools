import SwiftUI

/// How the picture of a new clip is built, shown on the clip of the stage, and how much the director may do in it.
struct LayoutsTab: View {
    let shell: ShellModel
    let model: StartModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.layoutsTab")
        switch model.look {
        case .idle, .loading: PageWaits(title: "Reading the layouts")
        case .failed(let failure): PageFailed(failure: failure) { Task { await model.read(shell.looked?.id) } }
        case .loaded(let look): loaded(look)
        }
    }

    private func name(_ slug: String) -> String { shell.streamers.first { $0.slug == slug }?.name ?? slug }

    private func loaded(_ look: ClipsStart) -> some View {
        let count = CGFloat(StartModel.layouts.count), width = ((size.width - 18 * (count - 1)) / count).rounded(.down)
        // The tiles have the shape of a phone and leave room for the panel under them.
        let height = min(width * 16 / 9, max(180, size.height - 390)), tile = CGSize(width: min(width, (height * 9 / 16).rounded()), height: height.rounded())
        return VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: "Every new clip\(model.streamer.map { " of \(name($0))" } ?? "") starts like this. The clip itself can always have another one.").font(ClipsFont.read(14)).foregroundStyle(skin(.second)).lineLimit(1).padding(.top, 16)
            HStack(alignment: .top, spacing: 18) {
                ForEach(StartModel.layouts, id: \.id) { layout in LayoutChoice(shell: shell, still: model.stills[layout.id], refused: model.refused[layout.id], layout: layout, size: tile, isChosen: layout.id == look.layout, isWalked: layout.id == model.pointedLayout) { model.set("layout", .text(layout.id)) } }
            }
            .frame(maxHeight: .infinity)
            .padding(.vertical, 16)
            panel(look).padding(.bottom, 26)
        }
        .task(id: shell.looked?.id) { if let card = shell.looked { await model.readStills(card.id, at: min(card.durationSec * 0.4, 12)) } }
    }

    private func panel(_ look: ClipsStart) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline) {
                Text("How much happens in it").font(.system(size: 22, weight: .black, design: .rounded)).lineLimit(1)
                Spacer(minLength: 12)
                OnlyForHim(shell: shell, streamer: model.streamer) { model.streamer = $0 }
            }
            HStack(alignment: .top, spacing: 14) {
                choice("Zooms", [("none", "None"), ("few", "Few"), ("many", "Many")], look.zooms) { model.set("zooms", .text($0)) }
                choice("The chat in the picture", [("none", "None"), ("few", "Few"), ("many", "Many")], look.chat) { model.set("chat", .text($0)) }
                choice("By itself", [("careful", "Careful"), ("normal", "Normal"), ("wild", "Wild")], look.mode) { model.set("mode", .text($0)) }
            }
            Text(verbatim: ["careful": "Only effects at sure moments, and few of them.", "wild": "More effects, and at weaker moments too."][look.mode] ?? "Effects at clear moments. You see each one before it is posted.").font(ClipsFont.read(13.5)).lineLimit(1)
        }
        .foregroundStyle(skin(.ink))
        .padding(.horizontal, 24)
        .padding(.vertical, 20)
        .frame(width: size.width, height: 172, alignment: .topLeading)
        .background(skin(.game), in: RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous))
    }

    private func choice(_ name: String, _ choices: [(id: String, title: String)], _ chosen: String, _ choose: @escaping (String) -> Void) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(verbatim: name).font(ClipsFont.name(13.5)).lineLimit(1)
            PanelChoice(name: name, choices: choices, chosen: chosen, choose: choose)
        }
        .frame(maxWidth: .infinity)
    }
}

private struct LayoutChoice: View {
    let shell: ShellModel
    let still: String?
    let refused: String?
    let layout: (id: String, title: String, about: String)
    let size: CGSize
    let isChosen: Bool
    let isWalked: Bool
    let choose: () -> Void
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.layoutChoice")
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        Button(action: choose) {
            VStack(spacing: 10) {
                ZStack {
                    skin(.field)
                    // The real picture of this clip in this layout; until it is drawn, the clip as it is.
                    if let still { ClipsPicture(filling: still, pixels: 480) } else { ClipsPicture(filling: shell.looked?.still, pixels: 480).opacity(refused == nil ? 0.35 : 0.18) }
                    if let refused { Text(verbatim: refused).font(ClipsFont.label(11.5)).foregroundStyle(skin(.text)).multilineTextAlignment(.center).lineLimit(7).padding(10) }
                }
                .frame(width: size.width, height: size.height)
                .clipShape(shape)
                .overlay { if isChosen { TileRing() } }
                .overlay { if isWalked, !isChosen { RoundedRectangle(cornerRadius: 25, style: .continuous).inset(by: -5).strokeBorder(skin(.second), style: StrokeStyle(lineWidth: 2, dash: [7, 5])) } }
                .scaleEffect((isPointed || isWalked) && moves.isFull ? 1.03 : 1)
                Text(verbatim: layout.title).font(ClipsFont.name(13.5)).foregroundStyle(isChosen ? skin(.text) : skin(.second)).lineLimit(1)
                Text(verbatim: layout.about).font(ClipsFont.read(12)).foregroundStyle(skin(.second)).multilineTextAlignment(.center).lineLimit(3).frame(width: size.width).padding(.top, -4)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .instantTooltip(layout.about)
        .accessibilityLabel(layout.title)
        .accessibilityHint(layout.about)
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }
}
