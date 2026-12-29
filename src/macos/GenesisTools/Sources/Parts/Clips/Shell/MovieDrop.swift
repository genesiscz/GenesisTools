import AppKit
import SwiftUI
import UniformTypeIdentifiers

extension ClipsAPI {
    /// A movie of this Mac or an address becomes a clip.
    enum AddClip: ClipsMethod {
        static let name = "clip.add"
        struct Params: Encodable { var path: String?; var url: String?; var streamer: String? }
        typealias Result = JobAnswer
    }
}

extension ShellModel {
    /// What a person let go over the window. On the page of a streamer the clips are his.
    func drop(_ urls: [URL]) {
        HubMainBusy.measure("clips.shell.drop")
        let owner = person?.slug
        let taken = urls.filter { !$0.isFileURL || Self.isMovie($0) }
        guard !taken.isEmpty else {
            let name = urls.first?.lastPathComponent ?? "This"
            return work.notice = .init(text: urls.count > 1 ? "None of these files is a video." : "“\(name)” is not a video.", isError: true)
        }
        Task {
            var added: [URL] = [], refused: [(url: URL, why: ClipsFailure)] = []
            for url in taken {
                do {
                    let span = HubPerf.begin("clips.clip.add", url.lastPathComponent, awaits: true)
                    defer { span.end() }
                    _ = try await backend.call(ClipsAPI.AddClip.self, .init(path: url.isFileURL ? url.path : nil, url: url.isFileURL ? nil : url.absoluteString, streamer: owner))
                    added.append(url)
                } catch { refused.append((url, ClipsService.failure(error, of: ClipsAPI.AddClip.name))) }
            }
            // With nothing added, the service's own sentence says all there is.
            if added.isEmpty, refused.count == 1 { return work.notice = .init(refused[0].why) }
            let left = urls.count - taken.count
            let what: String? = added.count > 1 ? "\(added.count) videos become clips."
                : added.first.map { $0.isFileURL ? "“\($0.lastPathComponent)” becomes a clip." : "The link becomes a clip." }
            let failed = refused.map { "“\($0.url.lastPathComponent)” was not added: \($0.why.sentence)" }
            let out = left == 0 ? nil : left == 1 ? "One file is not a video and stays out." : "\(left) files are not videos and stay out."
            let further = added.isEmpty ? nil : "“At work” says how far it is."
            work.notice = .init(text: ([what] + failed + [out, further]).compactMap { $0 }.joined(separator: " "), isError: !refused.isEmpty)
        }
    }

    static func isMovie(_ url: URL) -> Bool { UTType(filenameExtension: url.pathExtension)?.conforms(to: .movie) ?? false }

    /// Whose clip it becomes, for the sign while the file is over the window.
    var dropOwner: String? { person.map { work.streamerName($0.slug) } }
}

/// Takes a video or a link anywhere over the window. AppKit finds the target of a drag by its frame, so this view lets every
/// click through and still gets the drop.
struct MovieDrop: NSViewRepresentable {
    let take: ([URL]) -> Void
    let isOver: (Bool) -> Void

    func makeNSView(context: Context) -> Target { Target() }

    func updateNSView(_ view: Target, context: Context) { (view.take, view.isOver) = (take, isOver) }

    final class Target: NSView {
        var take: ([URL]) -> Void = { _ in }
        var isOver: (Bool) -> Void = { _ in }

        override init(frame: NSRect) {
            super.init(frame: frame)
            registerForDraggedTypes([.fileURL, .URL])
            setAccessibilityElement(false)
        }

        @available(*, unavailable) required init?(coder: NSCoder) { nil }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        private func urls(_ drag: NSDraggingInfo) -> [URL] {
            // What the window itself lets go of, such as a clip on its way to the Finder, does not come back in.
            guard drag.draggingSource == nil else { return [] }
            return drag.draggingPasteboard.readObjects(forClasses: [NSURL.self]) as? [URL] ?? []
        }

        override func draggingEntered(_ drag: NSDraggingInfo) -> NSDragOperation {
            guard !urls(drag).isEmpty else { return [] }
            isOver(true)
            return .copy
        }

        override func draggingExited(_ drag: NSDraggingInfo?) { isOver(false) }
        override func draggingEnded(_ drag: NSDraggingInfo) { isOver(false) }

        override func performDragOperation(_ drag: NSDraggingInfo) -> Bool {
            let dropped = urls(drag)
            isOver(false)
            guard !dropped.isEmpty else { return false }
            take(dropped)
            return true
        }
    }
}

/// The window while a video is over it.
struct DropSign: View {
    let owner: String?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.dropSign")
        VStack(spacing: 16) {
            Snip(size: 120, mood: .looks)
            Text(verbatim: owner.map { "Let go, and it becomes a clip of \($0)" } ?? "Let go, and it becomes a clip").font(ClipsFont.page(30)).foregroundStyle(skin(.text)).multilineTextAlignment(.center)
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(skin(.window).opacity(0.9))
        .overlay(RoundedRectangle(cornerRadius: 26, style: .continuous).inset(by: 14).strokeBorder(skin(.text), style: StrokeStyle(lineWidth: 3, dash: [12, 9])))
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
