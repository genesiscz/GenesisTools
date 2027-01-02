import GenesisKit
import SwiftUI

/// Beside the clip: what the chosen effect does at three moments, and the parts that it is made of. With nothing chosen, the
/// effects of the clip and the stream.
struct EffectsDesk: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.effectsDesk")
        VStack(alignment: .leading, spacing: 0) {
            if let proposal = model.effectInHand {
                DeskHead("What it does")
                EffectMoments(model: model, proposal: proposal).padding(.top, 6)
                parts(proposal).padding(.top, 16)
            } else {
                let inside = model.blocks.filter { model.isIn($0) && $0.apart != true }
                if !inside.isEmpty {
                    DeskHead("In this clip")
                    // lint-rules-ignore: short list (the effects of one clip)
                    ForEach(inside) { row($0) }
                    Spacer(minLength: 0).frame(height: 14)
                }
                StreamPart(model: model)
            }
        }
        .padding(3)
        .padding(.bottom, 8)
    }

    private func row(_ proposal: ClipsProposal) -> some View {
        Button { model.pick(proposal: proposal.id) } label: {
            HStack(spacing: 12) {
                Text(verbatim: ClipsTime.clock(proposal.atSec)).font(ClipsFont.label(12.5)).monospacedDigit().foregroundStyle(skin(.second)).frame(width: 40, alignment: .leading)
                Text(verbatim: model.title(ofEffect: proposal.effect)).font(ClipsFont.label(14)).foregroundStyle(skin(.text)).lineLimit(1)
                Spacer(minLength: 6)
                Text(verbatim: ClipsWindowModel.seconds(proposal.toSec - proposal.atSec)).font(ClipsFont.read(12)).monospacedDigit().foregroundStyle(skin(.second))
            }
            .padding(.horizontal, 9)
            .frame(height: 31)
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
    }

    @ViewBuilder private func parts(_ proposal: ClipsProposal) -> some View {
        let parts = model.items(of: proposal), isIn = model.isIn(proposal), isApart = proposal.apart == true
        if isIn, !parts.isEmpty {
            DeskHead(isApart ? "Its parts, yours now" : "It is made of \(Plural.count(parts.count, "part"))") {
                if !isApart { Button { model.takeApart(proposal) } label: { KeyLabel(title: "Take it apart", symbol: "square.stack.3d.up.fill") }.buttonStyle(.clipsKey(.main)) }
            }
            VStack(spacing: 7) { ForEach(parts) { PartRow(model: model, item: $0, isApart: isApart) } }.padding(.top, 7)
            Text(isApart ? "Choose one: it opens in its own tool." : "Apart, each one is yours: it opens in its own tool, and the director never moves it again.")
                .font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true).padding(.top, 10)
        } else if isIn {
            Text("It changes the cut or the sound, so it puts nothing onto the picture.").font(ClipsFont.read()).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
        } else {
            Text("Its parts show here when it is in the clip.").font(ClipsFont.read()).foregroundStyle(skin(.second))
        }
    }
}

private struct PartRow: View {
    let model: ClipsWindowModel
    let item: ClipsItem
    let isApart: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.partRow")
        let tool = ToolNames[TimelineContent.tool(item.kind)], shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        HStack(spacing: 12) {
            Image(systemName: tool.symbol).font(.system(size: 13, weight: .bold)).foregroundStyle(skin(.ink)).frame(width: 28, height: 28).background(tool.color, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: item.title).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text)).lineLimit(1)
                Text(verbatim: item.toSec > item.fromSec ? "\(ClipsTime.fine(item.fromSec)) to \(ClipsTime.fine(item.toSec))" : "At \(ClipsTime.fine(item.fromSec))").font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second))
            }
            Spacer(minLength: 6)
            if isApart {
                Text(verbatim: tool.title).font(ClipsFont.label(12.5)).foregroundStyle(skin(.second))
                Image(systemName: "chevron.right").font(.system(size: 10, weight: .bold)).foregroundStyle(skin(.second))
            }
        }
        .padding(.horizontal, 11)
        .frame(height: 46)
        .background(Color.roomPlate, in: shape)
        .overlay { if model.isChosen(item) { shape.strokeBorder(skin(.text), lineWidth: 2.5) } }
        .contentShape(shape)
        .onTapGesture { if isApart { model.choose(model.ref(of: item)) } else { model.show(item.fromSec + min(0.4, (item.toSec - item.fromSec) / 2)) } }
        .instantTooltip(isApart ? "Open it in \(tool.title)" : "Look at it")
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
    }
}

/// The clip at the start, in the middle and at the end of an effect.
private struct EffectMoments: View {
    let model: ClipsWindowModel
    let proposal: ClipsProposal
    @State private var pictures: [Int: CGImage] = [:]
    /// A moment that is cut out of the clip has no picture, and its place goes.
    @State private var without: Set<Int> = []
    /// Why a picture did not come, when its moment is still in the clip.
    @State private var failure: ClipsFailure?
    @State private var tries = 0
    @Environment(\.clipsSkin) private var skin

    private struct Asked: Equatable { let id: String; let from: Double; let to: Double; let values: [String: ClipsValue?]?; let variant: String?; let tries: Int }

    var body: some View {
        let _ = RenderProbe.hit("clips.effectMoments")
        let seconds = Self.seconds(proposal)
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 12) {
                ForEach(Array(seconds.enumerated()).filter { !without.contains($0.offset) }, id: \.offset) { index, second in
                    Button { model.show(second) } label: {
                        VStack(alignment: .leading, spacing: 7) {
                            ZStack {
                                Color.black
                                if let picture = pictures[index] { Image(decorative: picture, scale: 1).resizable().aspectRatio(contentMode: .fill) } else if failure == nil { Snip(size: 22, mood: .works) }
                            }
                            .aspectRatio(model.stageShape, contentMode: .fit)
                            .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
                            Text(verbatim: ClipsTime.fine(second)).font(ClipsFont.label(12.5)).monospacedDigit().foregroundStyle(skin(.second))
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(CardPress())
                    .instantTooltip("Go there")
                    .accessibilityLabel("Go to \(ClipsTime.clock(second))")
                    .frame(maxWidth: model.isWide ? 220 : 140)
                }
                Spacer(minLength: 0)
            }
            if let failure { FailureInline(failure.report("Draw the moments"), form: .compact, identifier: "clips-moments-failure") { tries += 1 } }
        }
        .task(id: Asked(id: proposal.id, from: proposal.atSec, to: proposal.toSec, values: proposal.values, variant: model.variant(of: proposal), tries: tries)) {
            (pictures, without, failure) = ([:], [], nil)
            await model.pictures(andLayouts: false, within: .seconds(3))
            for (index, second) in seconds.enumerated() {
                guard !Task.isCancelled, let id = model.clipID else { return }
                do {
                    let answer = try await model.backend.call(ClipsAPI.Still.self, .init(clipId: id, id: model.reference(proposal), atSec: second, width: 280))
                    guard let image = await ClipEdit.read(answer.path) else { throw ClipsFailure(sentence: "The picture of this moment cannot be read.", detail: answer.path) }
                    if !Task.isCancelled { pictures[index] = image }
                } catch {
                    guard !Task.isCancelled else { return }
                    let why = ClipsService.failure(error, of: ClipsAPI.Still.name)
                    if why.saysCutOut { without.insert(index) } else { failure = why }
                }
            }
        }
    }

    /// Its start when something is there already, its best moment, and shortly before its end.
    private static func seconds(_ proposal: ClipsProposal) -> [Double] {
        let length = max(0.2, proposal.toSec - proposal.atSec), best = proposal.seenAtSec ?? proposal.atSec + length / 2
        return [proposal.atSec + min(0.25, length * 0.12), best, proposal.toSec - min(0.3, length * 0.15)].map { ($0 * 100).rounded() / 100 }.reduce(into: []) { if !$0.contains($1) { $0.append($1) } }.sorted()
    }
}

extension Color {
    /// A plate in the coloured room of the clip.
    static let roomPlate = EditorSkin.pair(0x000000, 0xFFFFFF, 0.24, 0.62)
}
