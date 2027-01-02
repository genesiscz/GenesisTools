import GenesisKit

extension ClipsFailure {
    /// The report behind Details and "Report a bug", for a sheet or a row that shows this failure.
    func report(_ action: String) -> FailureReport {
        .unexpected(sentence, outcome: "\(action) failed", action: action, log: detail.isEmpty ? nil : detail)
    }
}

extension ClipsFailure {
    /// The service says that this second is cut out of the clip, so it has no picture and never will (preview.ts).
    var saysCutOut: Bool { sentence.contains("cut out of the clip") }
}
