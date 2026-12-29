import ImageIO
import SwiftUI

/// Over the clip on the stage of Looks: the same second with the chosen effect, or why it cannot stand there. The movie
/// plays underneath when a person presses the stage, and then this goes away.
struct EffectOnStage: View {
    let shell: ShellModel
    let seen: EffectSeen
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var image: CGImage?

    var body: some View {
        let _ = RenderProbe.hit("clips.effectOnStage")
        ZStack {
            if !shell.player.isPlaying {
                switch seen.picture {
                case .none: EmptyView()
                case .drawing: drawn.overlay(alignment: .bottom) { note("Drawing it") }
                case .shown: drawn
                case .refused(let why):
                    VStack(spacing: 12) {
                        Image(systemName: "hand.raised.fill").font(.system(size: 34, weight: .semibold))
                        Text(verbatim: why).font(ClipsFont.name(16)).lineSpacing(3).multilineTextAlignment(.center)
                    }
                    .foregroundStyle(.white).padding(28).frame(maxWidth: .infinity, maxHeight: .infinity).background(.black.opacity(0.72)).transition(.opacity)
                }
            }
        }
        .animation(moves.animation(ClipsMotion.stageFade), value: seen.picture)
        .allowsHitTesting(false)
        .task(id: seen.turn) { await read() }
        .onChange(of: seen.question?.clip) { image = nil }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var drawn: some View {
        if let image { FilledPicture(image: image).accessibilityElement().accessibilityLabel("The clip with \(shell.looks.effect?.title ?? "the effect")") }
    }

    private func note(_ words: String) -> some View {
        Text(verbatim: words).font(ClipsFont.name(13)).foregroundStyle(.white).padding(.horizontal, 12).frame(height: 28).background(.black.opacity(0.6), in: Capsule()).padding(.bottom, 16)
    }

    private func read() async {
        guard case .shown(let path, _) = seen.picture else { return }
        let span = HubPerf.begin("clips.effect.picture", URL(fileURLWithPath: path).lastPathComponent, awaits: true)
        defer { span.end() }
        // The service writes the next picture into the same file, so no cache by the path may answer here.
        image = await Task.detached {
            guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
            return CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
        }.value
    }
}
