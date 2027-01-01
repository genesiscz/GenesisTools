import AppKit

/// `GenesisTools --wake-file <audio file>`: the wake word on a recorded file, no microphone and no window
/// (GenesisKit Flow/Wake/WakeFileProbe.swift).
package func runWakeFile(_ args: [String]) -> Never {
    MainActor.assumeIsolated {
        Task { @MainActor in exit(await WakeFileProbe.run(args)) }
        RunLoop.main.run()
    }
    exit(70)
}
