import SwiftUI

/// The dial of a full video: one level for all of its clips. What somebody turned over in a clip stays as he said.
struct ClipsVideoAudience: Decodable, Equatable {
    struct Level: Decodable, Equatable { let id: String; let title: String; let about: String; let say: String }

    /// Nil: each clip keeps its own.
    let level: String?
    let levels: [Level]
    let say: String
}

extension ClipsAPI {
    enum VideoAudience: ClipsMethod {
        static let name = "audience.video"
        struct Params: Encodable { let id: String }
        typealias Result = ClipsVideoAudience
    }
}

/// Who may watch the whole video, on the bar of what holds for all of it. It opens the same dial that a clip has.
struct VideoAudienceKey: View {
    let model: CompilationModel
    let video: ClipsCompilation
    let isTight: Bool
    @State private var isOpen = false
    @State private var shown: ClipsVideoAudience?
    @State private var problem: String?
    @State private var tried: String?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.videoAudienceKey")
        Button { isOpen = true } label: {
            HStack(spacing: 6) {
                Text(verbatim: short).lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .bold)).foregroundStyle(skin(.second))
            }
            .fixedSize()
        }
        .buttonStyle(PopStyle())
        .accessibilityLabel("Who may watch it: \(title)")
        .popover(isPresented: $isOpen, arrowEdge: .bottom) { dial.frame(width: 380).padding(18) }
    }

    private static let titles = ["raw": "Raw", "grown-ups": "Grown-ups", "every-app": "Every app", "with-children": "With children"]
    private var title: String { video.compilation.audience.map { Self.titles[$0] ?? $0 } ?? "As each clip" }
    /// The narrow bar has no room for more, and the captions beside it use the same word.
    private var short: String { video.compilation.audience == nil && isTight ? "Own" : title }

    @ViewBuilder private var dial: some View {
        let level = tried ?? video.compilation.audience, step = shown?.levels.first { $0.id == level }
        VStack(alignment: .leading, spacing: 9) {
            Text("Who may watch it").font(ClipsFont.part(16)).foregroundStyle(skin(.text)).accessibilityAddTraits(.isHeader)
            if let shown {
                AudienceDial(steps: shown.levels.map { .init(id: $0.id, title: $0.title, about: $0.about) }, chosen: level, isTried: tried != nil && tried != video.compilation.audience,
                             move: { tried = $0 }, choose: { set($0) })
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: step?.about ?? "Each clip keeps the level that it has.").font(ClipsFont.strong(13)).foregroundStyle(skin(.text))
                    Text(verbatim: step?.say ?? shown.say).font(ClipsFont.read()).foregroundStyle(skin(.second))
                }
                .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 10) {
                    Text("Words that you turned over in a clip stay so.").font(ClipsFont.read(12)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    if video.compilation.audience != nil { Button("As each clip says") { set(nil) }.buttonStyle(.clipsKey(.quiet)).fixedSize() }
                }
            } else if let problem {
                VStack(alignment: .leading, spacing: 8) {
                    Text(verbatim: problem).font(ClipsFont.read()).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                    Button("Try again") { Task { await read() } }.buttonStyle(.clipsKey(.quiet)).fixedSize()
                }
                .frame(maxWidth: .infinity, minHeight: 90, alignment: .leading)
            } else {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 90)
            }
        }
        .task(id: video.compilation.audience) { await read() }
    }

    /// A read that fails leaves the dial that was read before.
    private func read() async {
        problem = nil
        do {
            shown = try await model.readAudience() ?? shown
        } catch {
            problem = ClipsService.failure(error, of: "audience.video").sentence
        }
    }

    private func set(_ level: String?) {
        tried = nil
        model.change(.audience(level))
    }
}

extension CompilationModel {
    func readAudience() async throws -> ClipsVideoAudience? {
        guard let openId else { return nil }
        do {
            return try await backend.call(ClipsAPI.VideoAudience.self, .init(id: openId))
        } catch {
            HubPerf.log("clips: no levels of a video: \(ClipsService.failure(error, of: "audience.video").sentence)")
            throw error
        }
    }
}
