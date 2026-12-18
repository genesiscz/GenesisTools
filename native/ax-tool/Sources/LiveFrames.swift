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
    private var failed = false
    private let wake: LiveNotifications

    init(wake: LiveNotifications) {
        self.wake = wake
    }

    func start(pid: pid_t, id: CGWindowID, fps: Int) throws {
        guard #available(macOS 14, *), CGPreflightScreenCaptureAccess() else {
            throw ObservedTreeError("Live frames need macOS 14 and Screen Recording access")
        }
        let content = try awaitResult { try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true) }
        guard let window = content.windows.first(where: { $0.windowID == id && $0.owningApplication?.processID == pid }) else {
            throw ObservedTreeError("Live window unavailable for capture")
        }
        let scale = min(1, 480 / max(1, window.frame.width, window.frame.height))
        let size = CGSize(width: max(2, window.frame.width * scale), height: max(2, window.frame.height * scale))
        let configuration = isolatedStreamConfiguration(size: size, fps: Double(fps))
        let capture = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: configuration, delegate: self)
        try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        try awaitResult { try await capture.startCapture() }
        stream = capture
    }

    func stop() {
        stream?.stopCapture(completionHandler: nil)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[String: Any]],
              let status = attachments.first?[SCStreamFrameInfo.status.rawValue] as? Int,
              SCFrameStatus(rawValue: status) == .complete,
              let buffer = CMSampleBufferGetImageBuffer(sample) else { return }
        let image = CIImage(cvPixelBuffer: buffer)
        guard let cg = context.createCGImage(image, from: image.extent), let gray = GrayImage(cg),
              history.record(gray, captured: sample.presentationTimeStamp.seconds) else { return }
        wake.signal()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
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
