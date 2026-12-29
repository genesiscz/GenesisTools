import SwiftUI

/// A clip as the video will show it, drawn from its edit in the shape of the video, until its movie in that shape is there
/// (`compilation.movie`). The movie behind it is the upright clip, so while it plays the picture says so.
struct EntryInShape: View {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry
    let format: String
    @State private var picture: CGImage?

    private struct Rest: Equatable { let entry: String; let second: Double; let isPlaying: Bool; let isReady: Bool }

    private var rest: Rest {
        Rest(entry: entry.id, second: (model.player.second * 10).rounded() / 10, isPlaying: model.player.isPlaying, isReady: model.player.status == .ready)
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.entryInShape")
        let isPlaying = model.player.isPlaying
        ZStack {
            if let picture, !isPlaying { Image(decorative: picture, scale: 1).resizable().aspectRatio(contentMode: .fill) }
            if isPlaying {
                Text("This is the upright clip. Pause to see it as the video shows it.").font(ClipsFont.label(12)).foregroundStyle(.white)
                    .padding(.horizontal, 12).padding(.vertical, 7).background(.black.opacity(0.7), in: Capsule())
                    .frame(maxHeight: .infinity, alignment: .top).padding(.top, 10).padding(.horizontal, 10)
            }
        }
        .allowsHitTesting(false)
        .clockTask({ rest }) {
            let rest = rest
            guard rest.isReady, !rest.isPlaying, entry.clip.gone == nil else { return }
            if picture != nil { try? await Task.sleep(for: .milliseconds(250)) }
            guard !Task.isCancelled else { return }
            // Nobody touched this shape yet: its captions come from the video, and only the build knows them.
            let asked = ClipsAPI.ShapeStill.Params(clipId: entry.clipId, format: format, bare: entry.face == "by-hand" ? nil : true, playsAtSec: rest.second)
            guard let still = try? await model.backend.call(ClipsAPI.ShapeStill.self, asked), !Task.isCancelled else { return }
            picture = await ClipEdit.read(still.path)
        }
    }
}

extension ClipsAPI {
    /// A clip in the shape of a video, at a second of what it plays there.
    enum ShapeStill: ClipsMethod {
        static let name = "proposal.still"
        struct Params: Encodable { let clipId: String; let format: String; let bare: Bool?; let playsAtSec: Double; var width = 1080 }
        struct Result: Decodable { let path: String }
    }
}
