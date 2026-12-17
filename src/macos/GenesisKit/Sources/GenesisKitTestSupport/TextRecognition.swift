import CoreGraphics
import Foundation
import Vision

/// Reads the text of a rendered picture for a test (the GenesisKit tests and the app's tests share it). Vision's accurate recognizer can fail to initialize its E5RT model
/// on a busy Mac (`e5rt_execution_stream_operation_create_precompiled_compute_operation_with_options`, error 13), on the
/// devices Vision picks and on the CPU alike. The failure passes within a moment, so the accurate recognizer reads the same
/// pixels again, on both, a few times with a short pause between the rounds. Only when every round fails does the fast one
/// read them, so every visible-word assertion still runs and a real widget regression is not hidden among runtime failures.
/// The fast recognizer misreads small text ("O tasks", "2of3open", "alb2c3d4"), so it is the last resort: on 2026-12-17
/// a Work run that fell to it after one failed try on each device lost "2 of 3 open", "facade42" and "acme/shop". A failure
/// to pick the CPU (the device list can throw) moves on to the next attempt too, so the fast recognizer always gets its turn.
public func recognizeText(in image: CGImage, with request: VNRecognizeTextRequest) throws {
    let pauses: [TimeInterval] = [0, 0.25, 0.5, 1, 2]
    for pause in pauses {
        if pause > 0 { Thread.sleep(forTimeInterval: pause) }
        do {
            try VNImageRequestHandler(cgImage: image).perform([request])
            return
        } catch {
            // The accurate recognizer on the CPU reads these pixels next.
        }
        do {
            try onCPU(request)
            try VNImageRequestHandler(cgImage: image).perform([request])
            return
        } catch {
            // The next round, after its pause, or the fast recognizer after the last one.
        }
    }
    request.recognitionLevel = .fast
    // Without the CPU, the fast recognizer still runs on the devices Vision picks.
    try? onCPU(request)
    try VNImageRequestHandler(cgImage: image).perform([request])
}

private func onCPU(_ request: VNRecognizeTextRequest) throws {
    for (stage, devices) in try request.supportedComputeStageDevices {
        if let cpu = devices.first(where: { if case .cpu = $0 { return true }; return false }) {
            request.setComputeDevice(cpu, for: stage)
        }
    }
}
