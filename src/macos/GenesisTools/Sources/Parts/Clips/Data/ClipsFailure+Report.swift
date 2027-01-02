import GenesisKit

extension ClipsFailure {
    /// The report behind Details and "Report a bug", for a sheet or a row that shows this failure.
    func report(_ action: String) -> FailureReport {
        .unexpected(sentence, outcome: "\(action) failed", action: action, log: detail.isEmpty ? nil : detail)
    }
}
