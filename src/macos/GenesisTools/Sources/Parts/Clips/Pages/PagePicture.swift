import AppKit
import LinkPresentation
import SwiftUI

/// The picture of a web page, so that a person knows it again without a browser. Until it is there, and when the page has
/// none, its address says the same.
struct PagePicture: View {
    let page: URL
    @Environment(\.clipsSkin) private var skin
    @State private var picture: NSImage?
    @State private var isLooking = true

    var body: some View {
        let _ = RenderProbe.hit("clips.pagePicture")
        ZStack {
            skin(.field)
            if let picture {
                Color.clear.overlay { Image(nsImage: picture).resizable().interpolation(.high).aspectRatio(contentMode: .fill) }
            } else {
                HStack(spacing: 8) {
                    Image(systemName: "globe").font(.system(size: 16, weight: .semibold))
                    Text(verbatim: isLooking ? "Loading the picture of the page" : page.host() ?? "").font(ClipsFont.label(12.5)).lineLimit(1)
                }
                .foregroundStyle(skin(.second)).padding(10)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityElement()
        .accessibilityLabel(picture == nil ? "The page" : "A picture of the page")
        .task(id: page) { await look() }
    }

    /// The number of a YouTube video in its address.
    static func video(_ page: URL) -> String? {
        guard let host = page.host(), host.contains("youtu") else { return nil }
        if host.contains("youtu.be") { return page.pathComponents.dropFirst().first }
        return URLComponents(url: page, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "v" }?.value
    }

    private func look() async {
        defer { isLooking = false }
        let span = HubPerf.begin("clips.page.picture", page.lastPathComponent, awaits: true)
        defer { span.end() }
        // YouTube asks a stranger about cookies first, and its picture of a video stands at a known place.
        if let video = Self.video(page), let still = URL(string: "https://i.ytimg.com/vi/\(video)/hqdefault.jpg") {
            var request = URLRequest(url: still)
            request.timeoutInterval = 10
            guard let (data, _) = try? await URLSession(configuration: .ephemeral).data(for: request) else { return }
            picture = NSImage(data: data)
            return
        }
        let provider = LPMetadataProvider()
        provider.timeout = 10
        guard let found = try? await provider.startFetchingMetadata(for: page), let image = found.imageProvider else { return }
        picture = await withCheckedContinuation { done in
            _ = image.loadObject(ofClass: NSImage.self) { object, _ in done.resume(returning: object as? NSImage) }
        }
    }
}

extension ClipsStreamerPage.May {
    /// "He said it at 0:48 of a video on TikTok, 17 December 2026."
    var place: String {
        let address = url.flatMap(URL.init), host = address?.host()?.replacingOccurrences(of: "www.", with: "")
        let site = host.map { host in ["youtube", "twitch", "kick", "tiktok", "instagram"].first { host.contains($0) }.map(ClipsWords.site) ?? host }
        let how = switch `where` {
        case "speech": "He said it " + (atSec.flatMap { $0 > 0 ? "at \(ClipsTime.clock($0)) of a video" : nil } ?? "in a video")
        case "comment": "He wrote it in a comment"
        default: address.flatMap(PagePicture.video) == nil ? "He wrote it on a page" : "He wrote it under a video"
        }
        let day = ClipsTime.date(date).map { $0.formatted(.dateTime.day().month(.wide).year().locale(Locale(identifier: "en_GB"))) }
        return how + (site.map { $0.contains(".") ? " of \($0)" : " on \($0)" } ?? "") + (day.map { ", \($0)." } ?? ". Nobody noted the day.")
    }
}
