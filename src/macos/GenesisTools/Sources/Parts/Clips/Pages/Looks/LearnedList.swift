import SwiftUI

/// The key on Looks that opens what the app learned from the streamer of the clip on the stage.
struct LearnedKey: View {
    let model: LearnedModel
    let name: String
    @State private var isOpen = false

    var body: some View {
        let _ = RenderProbe.hit("clips.learnedKey")
        let count = model.rows.value?.count ?? 0
        Button { isOpen = true } label: {
            ViewThatFits(in: .horizontal) {
                label("Learned from \(name)", count)
                label("Learned", count)
            }
        }
        .buttonStyle(.clipsKey())
        .instantTooltip("What the app learned from \(name), and how to forget it")
        .accessibilityLabel("What the app learned from \(name), \(count)")
        .popover(isPresented: $isOpen, arrowEdge: .bottom) { LearnedList(model: model, name: name) }
    }

    private func label(_ title: String, _ count: Int) -> some View {
        HStack(spacing: 7) {
            Text(verbatim: title)
            if count > 0 { Text(verbatim: "\(count)").monospacedDigit().opacity(0.6) }
        }
        .fixedSize()
    }
}

struct LearnedList: View {
    let model: LearnedModel
    let name: String
    @Environment(\.clipsSkin) private var skin

    private static let signs = ["effect": "wand.and.stars", "word": "textformat", "camera": "web.camera.fill"]

    var body: some View {
        let _ = RenderProbe.hit("clips.learnedList")
        VStack(alignment: .leading, spacing: 0) {
            PartTitle("What the app learned from \(name)", size: 17).padding(.bottom, 4)
            switch model.rows {
            case .idle, .loading: note("Reading it")
            case .failed(let failure): note(failure.sentence)
            case .loaded(let rows):
                if rows.isEmpty { note("Nothing yet. Keep effects or take them out, and it learns what fits him.") } else {
                    FittedScroll(maxHeight: 380) { VStack(spacing: 0) { ForEach(rows) { row($0, isLast: $0.id == rows.last?.id) } } }
                }
            }
            if let problem = model.problem { Text(verbatim: problem.sentence).font(ClipsFont.read(12.5)).foregroundStyle(skin(.warning)).padding(.top, 8) }
        }
        .padding(20)
        .frame(width: 440, alignment: .leading)
    }

    private func note(_ words: String) -> some View { Text(verbatim: words).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true).padding(.top, 4) }

    private func row(_ row: ClipsLearned, isLast: Bool) -> some View {
        HStack(spacing: 12) {
            Image(systemName: Self.signs[row.kind] ?? "circle.fill").font(.system(size: 12, weight: .bold)).foregroundStyle(skin(.second)).frame(width: 20).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.say).font(ClipsFont.name(13)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                if let so = row.so { Text(verbatim: so).font(ClipsFont.read(12)).foregroundStyle(skin(.second)) }
            }
            Spacer(minLength: 8)
            // lint-rules-ignore: short list (what was learned from one streamer)
            Button("Forget") { model.forget(row) }.buttonStyle(.clipsKey()).accessibilityLabel("Forget: \(row.say)")
        }
        .padding(.vertical, 10)
        .overlay(alignment: .bottom) { if !isLast { skin(.hairline).frame(height: 1).padding(.leading, 32) } }
    }
}
