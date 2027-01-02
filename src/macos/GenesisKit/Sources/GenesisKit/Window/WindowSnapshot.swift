import AppKit
import ScreenCaptureKit

/// Draws a window for a `--snapshot` run as the window server composes it, Liquid Glass included.
///
/// `cacheDisplay` draws the layer tree on the CPU (`CALayer.render(in:)`), and that renderer skips the backdrop and
/// portal layers a `.glassEffect` is made of. SwiftUI routes the content a glass view samples through those portals
/// too, so a settings page holding glass came out transparent: one glass search field blanked its card, two (Projects /
/// Sessions since 2026-10-10) blanked the whole page, and under the Glass theme every card is glass, so every page was
/// blank. The live window was never affected: the window server draws the same layers.
///
/// ScreenCaptureKit captures that composite, but it also applies the window's alpha, so the alpha-0 snapshot window
/// would come out empty. The window is therefore lowered to the minimum level, and only once an opaque desktop picture
/// covers all of it does it become opaque for the capture. It never shows on screen. Without a Screen Recording grant,
/// or with nothing covering it, the snapshot falls back to `cacheDisplay` and says so.
@MainActor
public enum WindowSnapshot {
    public struct Capture {
        public let image: NSBitmapImageRep
        /// "window server", or "cacheDisplay (<why>; Liquid Glass and what it covers stay transparent)".
        public let method: String
    }

    /// A row of `CGWindowListCopyWindowInfo`, reduced to what decides whether a window is hidden.
    public struct ListedWindow: Equatable {
        public var number: Int
        public var layer: Int
        public var alpha: Double
        public var bounds: CGRect

        public init(number: Int, layer: Int, alpha: Double, bounds: CGRect) {
            self.number = number
            self.layer = layer
            self.alpha = alpha
            self.bounds = bounds
        }

        init?(_ info: [String: Any]) {
            guard let number = info[kCGWindowNumber as String] as? Int,
                  let layer = info[kCGWindowLayer as String] as? Int,
                  let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
            else { return nil }
            self.init(number: number, layer: layer, alpha: info[kCGWindowAlpha as String] as? Double ?? 1, bounds: rect)
        }
    }

    /// The window `capture` draws `window` with.
    public static func capture(_ window: NSWindow) async -> Capture? {
        let reason: String
        if CGPreflightScreenCaptureAccess() {
            do {
                let image = try await windowServerImage(window)
                let bar = (window.frame.height - window.contentLayoutRect.height) / window.frame.height * CGFloat(image.pixelsHigh)
                return Capture(image: window.isSheet ? withoutTitleBar(image, pixels: Int(bar.rounded())) : image, method: "window server")
            } catch {
                reason = (error as? Failure)?.description ?? error.localizedDescription
            }
        } else {
            reason = "no Screen Recording grant"
        }

        guard let view = window.contentView, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
            return nil
        }

        view.cacheDisplay(in: view.bounds, to: rep)
        return Capture(image: rep, method: "cacheDisplay (\(reason); Liquid Glass and what it covers stay transparent)")
    }

    /// The picture of a sheet without the title bar that the window server draws while its parent is not on the screen. No
    /// real sheet shows one. The new top takes the round corners of the bottom.
    static func withoutTitleBar(_ image: NSBitmapImageRep, pixels bar: Int) -> NSBitmapImageRep {
        let width = image.pixelsWide, height = image.pixelsHigh - bar
        guard bar > 0, height > 0, let whole = image.cgImage, let rest = whole.cropping(to: CGRect(x: 0, y: bar, width: width, height: height)),
              let space = rest.colorSpace,
              let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return image }
        let area = CGRect(x: 0, y: 0, width: width, height: height)
        context.draw(rest, in: area)
        context.setBlendMode(.destinationIn)
        context.translateBy(x: 0, y: CGFloat(height))
        context.scaleBy(x: 1, y: -1)
        context.draw(rest, in: area)
        guard let drawn = context.makeImage() else { return image }
        return NSBitmapImageRep(cgImage: drawn)
    }

    /// Whether a desktop picture (a window at or below the desktop level, opaque) covers all of `bounds`. Desktop icons
    /// sit above the desktop level and are transparent between the icons, so they never count.
    public static func coveredByDesktopPicture(_ bounds: CGRect, above: [ListedWindow], desktopLevel: Int) -> Bool {
        above.contains { $0.layer <= desktopLevel && $0.alpha >= 1 && $0.bounds.contains(bounds) }
    }

    private enum Failure: Error, CustomStringConvertible {
        case notHidden, notListed, noAnswer
        case screenCaptureKit(String)

        var description: String {
            switch self {
            case .notHidden: return "no desktop picture covers the window"
            case .notListed: return "ScreenCaptureKit does not list the window"
            case .noAnswer: return "the window server did not answer within \(WindowSnapshot.windowServerDeadline)"
            case .screenCaptureKit(let message): return message
            }
        }
    }

    /// How long the window server may take to list the window and draw it before the capture falls back.
    nonisolated static let windowServerDeadline: Duration = .seconds(10)

    private static func listed(_ window: NSWindow, _ option: CGWindowListOption) -> [ListedWindow] {
        (CGWindowListCopyWindowInfo(option, CGWindowID(window.windowNumber)) as? [[String: Any]] ?? [])
            .compactMap(ListedWindow.init)
    }

    /// The window's own row once `done` holds, or nil after 2 s. The window server applies a level or alpha change
    /// asynchronously: right after `window.level = …` the window still lists at its old layer.
    private static func settled(_ window: NSWindow, until done: (ListedWindow) -> Bool) async throws -> ListedWindow? {
        let deadline = ContinuousClock.now + .seconds(2)
        while true {
            if let own = listed(window, .optionIncludingWindow).first(where: { $0.number == window.windowNumber }),
               done(own)
            {
                return own
            }

            guard ContinuousClock.now < deadline else { return nil }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    /// The window and the child windows it shows (a floating autocomplete list), each lowered under the desktop picture
    /// and made opaque for the capture, then put back.
    private static func windowServerImage(_ window: NSWindow) async throws -> NSBitmapImageRep {
        let windows = [window] + (window.childWindows ?? []).filter(\.isVisible)
        let saved = windows.map { ($0, $0.level, $0.alphaValue) }
        defer {
            for (each, level, alpha) in saved {
                each.alphaValue = alpha
                each.level = level
            }
        }

        let minimum = Int(CGWindowLevelForKey(.minimumWindow))
        var bounds: [CGRect] = []
        for each in windows {
            each.level = NSWindow.Level(rawValue: minimum)
            guard let own = try await settled(each, until: { $0.layer == minimum }),
                  coveredByDesktopPicture(own.bounds, above: listed(each, .optionOnScreenAboveWindow),
                                          desktopLevel: Int(CGWindowLevelForKey(.desktopWindow)))
            else { throw Failure.notHidden }
            bounds.append(own.bounds)
        }

        for each in windows {
            each.alphaValue = 1
            guard try await settled(each, until: { $0.alpha >= 1 }) != nil else { throw Failure.notHidden }
        }
        let numbers = windows.map { CGWindowID($0.windowNumber) }
        let area = bounds.dropFirst().reduce(bounds[0]) { $0.union($1) }
        // The window server can stop answering, and ScreenCaptureKit ignores cancellation: past the deadline the capture
        // falls back to `cacheDisplay` and the late answer is dropped.
        let capture = Task { () -> Result<CGImage, Failure> in
            do {
                return .success(numbers.count == 1 ? try await serverImage(numbers[0]) : try await serverImage(numbers, area: area))
            } catch {
                return .failure(error as? Failure ?? .screenCaptureKit(error.localizedDescription))
            }
        }
        guard let answer = await MediaThumbnailCache.firstResult(of: capture, within: windowServerDeadline) else {
            throw Failure.noAnswer
        }

        return NSBitmapImageRep(cgImage: try answer.get())
    }

    /// One window on its own (`desktopIndependentWindow`), not the display path below: the picture is the window's
    /// content at its own size and scale, with no shadow, and it does not depend on which display holds the window's
    /// centre or on what the display composes around it. The display path is for several windows, where a child's
    /// shadow over its parent belongs in the picture.
    private static func serverImage(_ number: CGWindowID) async throws -> CGImage {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let target = content.windows.first(where: { $0.windowID == number }) else { throw Failure.notListed }
        let filter = SCContentFilter(desktopIndependentWindow: target)
        let info = SCShareableContent.info(for: filter)
        let configuration = SCStreamConfiguration()
        configuration.width = Int((info.contentRect.width * CGFloat(info.pointPixelScale)).rounded())
        configuration.height = Int((info.contentRect.height * CGFloat(info.pointPixelScale)).rounded())
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true
        return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    }

    /// Several windows as the window server composes them on their display (a child's shadow over its parent
    /// included), cut to `area` (global coordinates, origin at the top left).
    private static func serverImage(_ numbers: [CGWindowID], area: CGRect) async throws -> CGImage {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        let targets = numbers.compactMap { number in content.windows.first { $0.windowID == number } }
        guard targets.count == numbers.count,
              let display = content.displays.first(where: { $0.frame.contains(CGPoint(x: area.midX, y: area.midY)) })
        else { throw Failure.notListed }
        let filter = SCContentFilter(display: display, including: targets)
        let scale = CGFloat(SCShareableContent.info(for: filter).pointPixelScale)
        let configuration = SCStreamConfiguration()
        configuration.sourceRect = area.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
        configuration.width = Int((area.width * scale).rounded())
        configuration.height = Int((area.height * scale).rounded())
        configuration.showsCursor = false
        configuration.backgroundColor = CGColor.clear
        return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    }
}

extension NSWindow {
    /// Shows a `--snapshot` window without it ever reaching the screen: alpha 0, no mouse, not in
    /// the window cycle. AppKit and WebKit still lay it out and draw it, so the PNG is complete,
    /// and nothing flashes on the desktop or takes the keystrokes of whoever is typing.
    public func orderInForSnapshot() {
        alphaValue = 0
        ignoresMouseEvents = true
        collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary]
        // The window server draws a window at the scale of the screen it is on, and a new window is on the screen
        // with the keyboard focus. With a 1x display beside a Retina one the same command wrote a picture of 1400 or
        // of 2800 px, by where the reader typed. The sharpest screen gives one size every time.
        // Only a screen that can hold the whole window counts: setFrameOrigin moves the window, it never shrinks it, and
        // a window taller than its display is not inside any desktop picture. Without such a screen the placement stays.
        let size = frame.size
        let fitting = NSScreen.screens.filter { $0.visibleFrame.width >= size.width && $0.visibleFrame.height >= size.height }
        if let sharpest = fitting.max(by: { $0.backingScaleFactor < $1.backingScaleFactor }) {
            let area = sharpest.visibleFrame
            setFrameOrigin(NSPoint(x: area.midX - frame.width / 2, y: area.midY - frame.height / 2))
        }
        orderFrontRegardless()
    }
}
