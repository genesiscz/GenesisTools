import AppKit
import SwiftUI

/// The pictures of a site, read once and kept while there is room. Nothing of them is written to the disk.
@MainActor
final class BrowsePictures {
    static let shared = BrowsePictures()
    private let ready = NSCache<NSString, NSImage>()
    /// How many are on the way, so that a picture of the window waits for them.
    private(set) var pending = 0
    private let session: URLSession = {
        let settings = URLSessionConfiguration.ephemeral
        settings.timeoutIntervalForRequest = 15
        return URLSession(configuration: settings)
    }()

    private init() { ready.countLimit = 400 }

    func now(_ address: String) -> NSImage? { ready.object(forKey: address as NSString) }

    func load(_ address: String) async -> NSImage? {
        if let image = now(address) { return image }
        let url = address.hasPrefix("/") ? URL(fileURLWithPath: address) : URL(string: address)
        guard let url else { return nil }
        pending += 1
        defer { pending -= 1 }
        let span = HubPerf.begin("clips.browse.picture", url.lastPathComponent, awaits: true)
        defer { span.end() }
        guard let answer = try? await session.data(from: url), let image = NSImage(data: answer.0) else { return nil }
        ready.setObject(image, forKey: address as NSString)
        return image
    }
}

/// A picture of a site that fills its place; the ground stands there until it came, and when it did not.
struct BrowsePicture: View {
    let address: String?
    var symbol = "photo"
    @State private var loaded: (address: String, image: NSImage)?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browsePicture")
        let image = loaded?.address == address ? loaded?.image : address.flatMap { BrowsePictures.shared.now($0) }
        skin(.field)
            .overlay {
                if let image {
                    Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fill)
                } else {
                    Image(systemName: symbol).font(.system(size: 18)).foregroundStyle(skin(.third))
                }
            }
            .clipped()
            .allowsHitTesting(false)
            .task(id: address) {
                guard let address, let image = await BrowsePictures.shared.load(address), !Task.isCancelled else { return }
                loaded = (address, image)
            }
    }
}
