import AppKit
import CoreImage
import Foundation

/// A picture of each look with a word that is said and a word that matters, on a clear background, for a list to choose
/// from (`--recorder --looks <file>`).
enum TextLookPictures {
    struct Order: Decodable {
        struct Item: Decodable {
            var look: TextLook
            var text: String
            var accent: Int?
            /// The word that is said, from 0.
            var said: Int
            var out: String
        }

        var width: Int
        var height: Int
        /// The height of the letters of a look of size 1, a share of the picture's height.
        var size: Double
        var items: [Item]
    }

    enum PictureError: LocalizedError {
        case notDrawn(String)

        var errorDescription: String? {
            switch self {
            case let .notDrawn(path): "\(path) could not be drawn"
            }
        }
    }

    static func draw(order path: String) throws -> [String: Any] {
        let order = try JSONDecoder().decode(Order.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        let context = CIContext()
        let ink = TextCardInk()
        let bounds = CGRect(x: 0, y: 0, width: order.width, height: order.height)
        for item in order.items {
            var px = order.size * Double(order.height)
            let words = TextCardLayout.words(of: item.text).count
            // A large look or a tall one is made as small as the picture asks for.
            var layout = TextCardLayout(text: item.text, look: item.look, px: px, wrapPx: bounds.width * 0.9, accent: item.accent)
            let room = min(bounds.width * 0.94 / (layout.box.right - layout.box.left), bounds.height * 0.88 / (layout.box.bottom - layout.box.top))
            if room < 1 {
                px *= room
                layout = TextCardLayout(text: item.text, look: item.look, px: px, wrapPx: bounds.width * 0.9 * room, accent: item.accent)
            }
            let step: Int64 = 1_000_000
            var moment = TextCardMoment.rest(words: words)
            for word in 0..<words {
                moment.words[word] = .init(sinceUs: item.look.show == .said ? step : Int64(item.said - word) * step + step / 2, lengthUs: step)
            }
            if item.look.show == .said { moment.words[min(item.said, words - 1)].sinceUs = step / 2 }
            let card = TextCard(layout: layout, look: item.look, accent: item.accent.map { EditProject.TextAccent(word: $0) })
            let middle = CGPoint(x: bounds.midX - (layout.box.left + layout.box.right) / 2, y: bounds.midY + (layout.box.top + layout.box.bottom) / 2)
            let clear = CIImage(color: .clear).cropped(to: bounds)
            let picture = card.draw(moment, centre: middle, ink: ink, over: clear).cropped(to: bounds)
            guard let space = CGColorSpace(name: CGColorSpace.sRGB), let drawn = context.createCGImage(picture, from: bounds, format: .RGBA8, colorSpace: space),
                  let png = NSBitmapImageRep(cgImage: drawn).representation(using: .png, properties: [:]) else {
                throw PictureError.notDrawn(item.out)
            }
            try png.write(to: URL(fileURLWithPath: item.out))
        }
        return ["ok": true, "pictures": order.items.count]
    }
}
