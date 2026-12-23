import CoreImage
import ScreenCaptureKit
import SnapshotSupport

/// Low resolution change detector. It cannot issue clickable references. Only a
/// fresh, privacy-filtered observation of the bound window can do that.
final class LiveFrames: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "control.live.frames")
    private let context = CIContext(options: [.cacheIntermediates: false])
    private var stream: SCStream?
    private var history = LiveFrameHistory()
    /// The newest frames in color, for an object that moves.
    private var colors = ColorTimeline()
    private var failed = false
    private let wake: LiveNotifications

    init(wake: LiveNotifications) {
        self.wake = wake
    }

    /// The capture service can drop a new helper while an older one ends (see `windowImage`). It then says that the
    /// user declined, or nothing at all, and asking again within the next second does not help.
    func start(pid: pid_t, id: CGWindowID, fps: Int) throws {
        guard #available(macOS 14, *), CGPreflightScreenCaptureAccess() else {
            throw ObservedTreeError("Live frames need macOS 14 and Screen Recording access")
        }
        do {
            try open(pid: pid, id: id, fps: fps)
        } catch let missing as ObservedTreeError {
            throw missing
        } catch {
            throw ObservedTreeError(
                "macOS did not start the window capture, although Screen Recording is allowed. "
                    + "Another control session may still be ending. Try again in a second.")
        }
    }

    @available(macOS 14, *)
    private func open(pid: pid_t, id: CGWindowID, fps: Int) throws {
        let content = try awaitResult(timeoutSeconds: 1) {
            try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        }
        guard let window = content.windows.first(where: { $0.windowID == id && $0.owningApplication?.processID == pid }) else {
            throw ObservedTreeError("Live window unavailable for capture")
        }
        let scale = min(1, 480 / max(1, window.frame.width, window.frame.height))
        let size = CGSize(width: max(2, window.frame.width * scale), height: max(2, window.frame.height * scale))
        let configuration = isolatedStreamConfiguration(size: size, fps: Double(fps))
        let capture = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: configuration, delegate: self)
        try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        do {
            try awaitResult(timeoutSeconds: 1) { try await capture.startCapture() }
        } catch {
            capture.stopCapture(completionHandler: nil)
            throw error
        }
        stream = capture
    }

    /// Waits for the end, so that the next helper does not meet a connection that is still going away.
    func stop() {
        guard let stream else { return }
        self.stream = nil
        let stopped = DispatchSemaphore(value: 0)
        stream.stopCapture { _ in stopped.signal() }
        _ = stopped.wait(timeout: .now() + 1)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[String: Any]],
              let status = attachments.first?[SCStreamFrameInfo.status.rawValue] as? Int,
              SCFrameStatus(rawValue: status) == .complete,
              let buffer = CMSampleBufferGetImageBuffer(sample) else { return }
        let image = CIImage(cvPixelBuffer: buffer)
        let captured = sample.presentationTimeStamp.seconds
        guard let cg = context.createCGImage(image, from: image.extent), let gray = GrayImage(cg),
              let color = ColorImage(cg) else { return }
        colors.record(color, captured: captured)
        if history.record(gray, captured: captured) { wake.signal() }
    }

    /// The last two frames that differ, oldest first. nil when the capture stopped, which is not a picture without the object.
    func recent() -> [(captured: Double, image: ColorImage)]? {
        queue.sync { failed ? nil : colors.frames }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        captureStopped()
    }

    func captureStopped() {
        queue.async { [self] in
            failed = true
            wake.signal()
        }
    }

    func report() -> [String: Any] {
        queue.sync {
            if failed { return ["ok": false, "error": "Window capture stopped"] }
            let frames: [[String: Any]] = history.frames.map { frame in
                ["sequence": frame.sequence, "captured": frame.captured, "width": frame.image.width,
                 "height": frame.image.height, "changed": frame.changes.map { [$0.minX, $0.minY, $0.width, $0.height] }]
            }
            return ["ok": true, "frames": frames]
        }
    }
}
