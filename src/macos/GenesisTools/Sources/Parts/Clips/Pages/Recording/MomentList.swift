import SwiftUI

/// The moments of a recording as a list: which ones show, in which order, and each one with the mark of its level. It has
/// one height, so nothing under it moves when a filter changes what is in it.
struct MomentList: View {
    static let height: CGFloat = 74

    let shell: ShellModel
    let model: RecordingModel
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    /// The page has a place for it while there is a moment at all, whatever the filter leaves.
    @MainActor static func shows(_ shell: ShellModel, _ model: RecordingModel) -> Bool {
        shell.can(ClipsAPI.MomentLevel.name) && !(model.activity.value?.spikes.isEmpty ?? true)
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.momentList")
        let moments = listed
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                ChoiceBar(name: "Which moments", choices: MomentChoice.Show.allCases.map { .init($0, $0.title) }, chosen: model.choice.show) { model.choice.show = $0 }
                Spacer(minLength: 4)
                ChoiceBar(name: "In which order", choices: MomentChoice.Order.allCases.map { .init($0, $0.title) }, chosen: model.choice.order) { model.choice.order = $0 }
            }
            .frame(height: 35)
            if moments.isEmpty {
                Text("No moment is of this kind.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).frame(height: 31)
            } else {
                ScrollViewReader { reader in
                    ScrollView(.horizontal) {
                        LazyHStack(spacing: 8) {
                            // lint-rules-ignore: short list (the moments of one recording, made only as they are seen)
                            ForEach(moments) { moment in chip(moment) }
                        }
                        .scrollOverflowContent()
                    }
                    .scrollIndicators(.never)
                    .scrollOverflowHints(.horizontal)
                    .onChange(of: model.moment) { _, now in
                        guard let now else { return }
                        withAnimation(moves.animation(ClipsMotion.land)) { reader.scrollTo(now) }
                    }
                }
                .frame(height: 31)
            }
        }
        .frame(height: Self.height, alignment: .top)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("The moments")
    }

    /// "All" has the skipped ones too, in the same order as the others.
    private var listed: [ClipsActivity.Spike] {
        let walked = shell.walkRows
        let moments = (walked + shell.skipped.filter { skipped in !walked.contains { $0.id == skipped.id } }).compactMap { item -> ClipsActivity.Spike? in
            if case .moment(let moment) = item.thing { return moment }
            return nil
        }
        if model.choice.order == .best { return moments.sorted { MomentChoice.isBetter($0, than: $1) } }
        return moments.sorted { ($0.fromSec, $0.id) < ($1.fromSec, $1.id) }
    }

    private func chip(_ moment: ClipsActivity.Spike) -> some View {
        let isFront = model.moment == moment.id
        // lint-rules-ignore: short list (the same moments)
        return Button { shell.choose(item: RecordingItem(thing: .moment(moment), atSec: moment.fromSec, weight: moment.score)) } label: {
            HStack(spacing: 6) {
                if let level = moment.level { LevelMark(level: level) }
                if moment.danger?.isRed == true { DangerMark(size: 11) }
                Text(verbatim: ClipsTime.clock(moment.fromSec)).font(ClipsFont.name(13)).monospacedDigit()
                Text(verbatim: moment.says).font(ClipsFont.read(12)).foregroundStyle(skin(.second)).lineLimit(1).frame(maxWidth: 190, alignment: .leading)
            }
            .foregroundStyle(skin(.text))
            .padding(.horizontal, 11)
            .frame(height: 31)
            .background(skin(.field), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay { if isFront { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(skin(.text), lineWidth: 2) } }
            .modifier(PointedChip())
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .accessibilityAddTraits(isFront ? .isSelected : [])
        .id(moment.id)
    }
}

/// A chip is a little brighter under the pointer.
private struct PointedChip: ViewModifier {
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    func body(content: Content) -> some View {
        content
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(skin(.text).opacity(isPointed ? 0.07 : 0)).allowsHitTesting(false))
            .onHover { isPointed = $0 }
    }
}
