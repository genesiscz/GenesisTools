import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// A clip whose movie was deleted or moved keeps its place, its picture and its reason. It says what happened, and it can
/// only be dropped or looked for.
struct GoneNotice: View {
    let card: ClipCard

    var body: some View {
        let _ = RenderProbe.hit("clips.goneNotice")
        VStack(spacing: 14) {
            Image(systemName: "questionmark.folder.fill").font(.system(size: 38, weight: .semibold)).foregroundStyle(.white)
            Text("The movie is gone").font(ClipsFont.page(26)).foregroundStyle(.white)
            Text(verbatim: card.gone ?? "").font(ClipsFont.read(13)).lineSpacing(3).foregroundStyle(.white.opacity(0.86)).multilineTextAlignment(.center).lineLimit(8).truncationMode(.middle).textSelection(.enabled)
            Text(verbatim: card.missing.flatMap { $0.canLoad ? nil : $0.whyNot } ?? "When it is back in its place, the clip works again.").font(ClipsFont.read(13)).foregroundStyle(.white.opacity(0.7)).multilineTextAlignment(.center)
        }
        .padding(26)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.black.opacity(0.74))
        .accessibilityElement(children: .combine)
    }
}

/// Parts of the movie were lost when it was loaded. The clip still plays, so this stands at the foot of the picture and
/// goes away while it plays.
struct LostNotice: View {
    let shell: ShellModel
    let card: ClipCard
    let lost: ClipCard.Lost

    var body: some View {
        let _ = RenderProbe.hit("clips.lostNotice")
        let canLoad = lost.canLoad && shell.can(ClipsAPI.LoadMovie.name)
        VStack(spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 13, weight: .semibold)).foregroundStyle(.yellow)
                Text(verbatim: canLoad ? lost.what : lost.say).font(ClipsFont.read(13)).lineSpacing(2).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            if canLoad { Button("Load it again") { shell.loadMovie(of: card) }.buttonStyle(.clipsKey(.paper, .small, fills: true)) }
        }
        .padding(12)
        .background(.black.opacity(0.78), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .padding(10)
        .opacity(shell.player.isPlaying ? 0 : 1)
        .allowsHitTesting(!shell.player.isPlaying)
        .accessibilityElement(children: .contain)
    }
}

/// The sign on its card, over the picture and never over the reason in the corner.
struct GoneSign: View {
    var size: CGFloat = 40

    var body: some View {
        Image(systemName: "questionmark.folder.fill").font(.system(size: size * 0.42, weight: .bold)).foregroundStyle(.white)
            .frame(width: size, height: size).background(.black.opacity(0.78), in: Circle())
            .overlay(Circle().strokeBorder(.white.opacity(0.7), lineWidth: 1.5))
            .instantTooltip("The movie of this clip is gone")
            .accessibilityHidden(true)
    }
}

/// No Keep: there is nothing to keep until the movie is back.
struct GoneKeys: View {
    let shell: ShellModel
    let card: ClipCard

    var body: some View {
        let _ = RenderProbe.hit("clips.goneKeys")
        let isDropped = shell.stage(of: card) == .dropped
        HStack(spacing: 10) {
            Button { shell.decide(card.id, isDropped ? .new : .dropped) } label: { KeyLabel(title: isDropped ? "Back" : "Drop", letter: "D") }.buttonStyle(.clipsKey(.room, .large, fills: true))
            let canLoad = card.missing?.canLoad == true && shell.can(ClipsAPI.LoadMovie.name)
            if card.missing != nil, shell.can(ClipsAPI.FindMovie.name) {
                Button("Find it…") { shell.findMovie(of: card) }.buttonStyle(.clipsKey(canLoad ? .room : .main, .large, fills: true)).instantTooltip("It was at \(card.missing?.path ?? "")")
            } else if let folder = card.goneFolder {
                Button("Show the folder") { NSWorkspace.shared.open(folder) }.buttonStyle(.clipsKey(.main, .large, fills: true)).instantTooltip(folder.path)
            }
            if canLoad { Button("Load it again") { shell.loadMovie(of: card) }.buttonStyle(.clipsKey(.main, .large, fills: true)) }
        }
    }
}

extension ClipsAPI {
    enum FindMovie: ClipsMethod {
        static let name = "clip.movie.find"
        struct Params: Encodable { let clipId: String; let path: String }
        struct Result: Decodable { let clip: ClipCard }
    }

    enum LoadMovie: ClipsMethod {
        static let name = "clip.movie.load"
        typealias Params = ClipRef
        typealias Result = JobAnswer
    }
}

extension ShellModel {
    /// A person shows where the file is now. The service takes a copy, and refuses one that is not this clip.
    func findMovie(of card: ClipCard) {
        let panel = NSOpenPanel()
        panel.message = "Where is the movie of “\(card.title)” now?"
        panel.prompt = "This is it"
        panel.allowedContentTypes = [.movie]
        panel.directoryURL = card.goneFolder
        guard panel.runModal() == .OK, let file = panel.url else { return }
        HubMainBusy.measure("clips.clip.findMovie")
        useMovie(at: file.path, for: card.id)
    }

    func useMovie(at path: String, for id: String) {
        Task {
            do {
                let span = HubPerf.begin("clips.movie.find", id, awaits: true)
                defer { span.end() }
                take(try await backend.call(ClipsAPI.FindMovie.self, .init(clipId: id, path: path)).clip)
                showAgain(id)
            } catch { work.notice = .init(ClipsService.failure(error, of: ClipsAPI.FindMovie.name)) }
        }
    }

    func loadMovie(of card: ClipCard) {
        HubMainBusy.measure("clips.clip.loadMovie")
        Task {
            do {
                let span = HubPerf.begin("clips.movie.load", card.id, awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.LoadMovie.self, .init(clipId: card.id))
                work.notice = .init(text: "The movie of “\(card.title)” is loaded again. The work at the foot of the list says how far it is.")
            } catch { work.notice = .init(ClipsService.failure(error, of: ClipsAPI.LoadMovie.name)) }
        }
    }
}

extension ClipCard {
    /// It has a place in the lists: it is ready, or it was and lost its movie. The others are still made.
    var isShown: Bool { ready || gone != nil }

    /// The nearest folder of the lost movie that still exists.
    var goneFolder: URL? {
        guard let path = missing?.path else { return nil }
        var folder = URL(fileURLWithPath: path).deletingLastPathComponent()
        while !FileManager.default.fileExists(atPath: folder.path), folder.path != "/" { folder.deleteLastPathComponent() }
        return folder.path == "/" ? nil : folder
    }
}
