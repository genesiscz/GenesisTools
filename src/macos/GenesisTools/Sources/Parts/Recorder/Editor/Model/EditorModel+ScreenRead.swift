import GenesisKit
import GenesisKitEditing
import SwiftUI

/// A read of the recording's screen text that runs now. The first one of a movie takes minutes, and the person goes on
/// with the edit meanwhile, so it says how far it is and can be stopped, also after the page was left and opened again.
struct ScreenRead: Equatable {
    /// The place that asked for it, and that shows it.
    enum Use { case hideText, privateData, search }

    var stage = "Reading the screen"
    /// Nil until the service says how far it is, and always nil when the command line reads.
    var fraction: Double?
    /// The service's call, which can be stopped; nil for the command line.
    var call: Int?
    var isStopping = false

    var words: String {
        if isStopping { return "Stopping…" }
        return fraction.map { "\(stage), \(NumberWords.percent($0))" } ?? "\(stage)…"
    }
}

extension EditorModel {
    /// Notes the read that `start` begins. `start` gets what to call at each step, and gives the call back.
    func readScreen(for use: ScreenRead.Use, _ start: (_ step: @escaping (LiveRecordingRPCClient.CallProgress) -> Void) -> Int?) {
        screenReads[use] = ScreenRead()
        let call = start { [weak self] step in MainActor.assumeIsolated { self?.screenReadStepped(step) } }
        // An answer that came at once ended the read already.
        screenReads[use]?.call = call
    }

    /// Two places that wait for the screen text wait for the same read, and only the one that started it hears its steps.
    private func screenReadStepped(_ step: LiveRecordingRPCClient.CallProgress) {
        for use in screenReads.keys {
            if let stage = step.label { screenReads[use]?.stage = stage }
            screenReads[use]?.fraction = step.fraction
        }
    }

    /// The read is over. True: the person stopped it, so its failure is no news.
    func endScreenRead(for use: ScreenRead.Use) -> Bool { screenReads.removeValue(forKey: use)?.isStopping == true }

    func stopScreenRead(for use: ScreenRead.Use) {
        guard let call = screenReads[use]?.call else { return }
        screenReads[use]?.isStopping = true
        session.cancel(call)
    }
}

/// How far a read of the screen is, and the key that stops it.
struct ScreenReadRow: View {
    let model: EditorModel
    let use: ScreenRead.Use

    var body: some View {
        let _ = RenderProbe.hit("recorder.screenReadRow")
        if let read = model.screenReads[use] {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(verbatim: read.words).font(.system(size: 12.5, weight: .medium).monospacedDigit()).foregroundStyle(RecorderPalette.text)
                        ProgressView(value: read.fraction).progressViewStyle(.linear).labelsHidden()
                    }
                    if read.call != nil {
                        PageKey("Stop", tooltip: "Ends the reading. Nothing changes in the edit", identifier: "recorder.screenRead.stop") { model.stopScreenRead(for: use) }
                            .disabled(read.isStopping)
                    }
                }
                Text("The first time takes some minutes. You can go on with the edit.").font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("recorder.screenRead")
        }
    }
}
