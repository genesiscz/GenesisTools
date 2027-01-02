import SwiftUI

/// "With" and "Without" on the preview of an idea: both movies are loaded and play in step. A press on a key stays, a hold
/// of "Without" shows it while it is held, and B switches.
struct CompareKeys: View {
    /// The effects that change only what a person hears.
    static let soundOnly: Set<String> = ["music-out", "dramatic-stop", "softer-scream"]

    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.compareKeys")
        let preview = model.preview
        VStack(spacing: 7) {
            if let effect = model.proposal?.effect, Self.soundOnly.contains(effect), let with = preview.shown, let without = preview.without {
                Text("You hear this one, the picture stays the same").font(ClipsFont.strong(12)).foregroundStyle(.white)
                SoundWaves(with: with, without: without, side: preview.side)
            }
            HStack(spacing: 6) {
                key(.with, "With")
                WithoutKey(preview: preview)
            }
        }
        .padding(9)
        .background(.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("With and without the idea")
    }

    private func key(_ side: ClipPreview.Side, _ title: String) -> some View {
        Button { model.preview.switchTo(side) } label: { KeyLabel(title: title) }
            .buttonStyle(.clipsKey(model.preview.side == side ? .main : .plain))
            .instantTooltip("The clip with the idea (B switches)")
            .accessibilityAddTraits(model.preview.side == side ? .isSelected : [])
    }
}

/// A click stays on "Without"; a hold shows it until the hand lets go.
private struct WithoutKey: View {
    let preview: ClipPreview
    @State private var pressed: (at: Date, before: ClipPreview.Side)?
    @State private var isPointed = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.withoutKey")
        let isChosen = preview.side == .without
        Text("Without").font(.system(size: 13.5, weight: .heavy, design: .rounded)).foregroundStyle(skin(isChosen ? .mainKeyText : .keyText))
            .padding(.horizontal, 12).frame(height: ClipsKeyStyle.Size.small.height)
            .background(skin(isChosen ? .mainKey : .key), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(skin(.text).opacity(isPointed ? 0.07 : 0)).allowsHitTesting(false))
            .contentShape(Rectangle())
            .onHover { isPointed = $0 }
            .focusable()
            .onKeyPress(keys: [.space, .return]) { _ in
                preview.switchTo(.without)
                return .handled
            }
            .gesture(DragGesture(minimumDistance: 0).onChanged { _ in
                guard pressed == nil else { return }
                pressed = (Date(), preview.side)
                preview.switchTo(.without)
            }.onEnded { _ in
                if let pressed, Date().timeIntervalSince(pressed.at) > 0.35 { preview.switchTo(pressed.before) }
                pressed = nil
            })
            .instantTooltip("The clip without it. Hold to look, let go to come back (B switches)")
            .accessibilityElement()
            .accessibilityLabel("Without")
            .accessibilityAddTraits(isChosen ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction { preview.switchTo(.without) }
    }
}

/// The sound of both movies over the same seconds of the clip, one above the other.
private struct SoundWaves: View {
    let with: ClipPreview.Shown
    let without: ClipPreview.Shown
    let side: ClipPreview.Side
    @State private var bars: (with: [Float], without: [Float]) = ([], [])

    var body: some View {
        let _ = RenderProbe.hit("clips.soundWaves")
        VStack(spacing: 4) {
            row("With", bars.with, isOn: side == .with)
            row("Without", bars.without, isOn: side == .without)
        }
        .task(id: [with.path, without.path]) {
            let first = await SoundWave.peaks(of: URL(fileURLWithPath: with.path))
            let second = await SoundWave.peaks(of: URL(fileURLWithPath: without.path))
            guard !Task.isCancelled else { return }
            let from = with.spans.first?.fromSec ?? 0, to = with.spans.last?.toSec ?? from
            bars = (SoundWave.bars(first, spans: with.spans, from: from, to: to, count: 60),
                    SoundWave.bars(second, spans: without.spans, from: from, to: to, count: 60))
        }
        .accessibilityElement()
        .accessibilityLabel("The two sound waves, with and without the idea")
    }

    private func row(_ title: String, _ values: [Float], isOn: Bool) -> some View {
        HStack(spacing: 6) {
            Text(verbatim: title).font(ClipsFont.label(11)).foregroundStyle(.white.opacity(isOn ? 1 : 0.6)).frame(width: 50, alignment: .leading)
            Canvas { context, size in
                let step = size.width / CGFloat(max(1, values.count))
                for (index, value) in values.enumerated() {
                    let height = max(1, CGFloat(min(1, value)) * size.height)
                    context.fill(Path(CGRect(x: CGFloat(index) * step, y: (size.height - height) / 2, width: max(1, step - 1), height: height)), with: .color(.white.opacity(isOn ? 0.95 : 0.5)))
                }
            }
            .frame(width: 180, height: 22)
        }
    }
}
