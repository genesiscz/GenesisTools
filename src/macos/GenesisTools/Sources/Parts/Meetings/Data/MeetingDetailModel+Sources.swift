import Foundation

// MARK: - The sources of the meeting (MeetingSourcesBlock.swift)

extension MeetingDetailModel {
    static func sourcesRead(_ id: String) -> MeetingsRead<MeetingSourcesReport> {
        .service(MeetingsAPI.Sources.self, .init(meeting: id), orRun: ["sources", id, "--json"])
    }

    /// The Context tab shows: the sources read now when nothing read them yet, or when they changed behind it.
    func ensureSources() {
        guard sources == .idle || sourcesStale else { return }
        readSources(quiet: sources != .idle)
    }

    /// Something the report reads changed. Behind another tab it waits for the next show.
    func sourcesChanged() {
        guard sources != .idle else { return }
        if tab == .context { readSources(quiet: true) } else { sourcesStale = true }
    }

    func readSources(quiet: Bool) {
        // A service of an older version does not know the sources, and then nothing of them shows.
        guard service?.offers(MeetingsAPI.Sources.name) ?? true else { return }
        sourcesStale = false
        read(\.sources, generation: \.sourcesGeneration, Self.sourcesRead(id), quiet: quiet, revision: .sources)
    }

    /// Whether the block is open: what the reader did last, else the window's setting.
    func sourcesAreOpen(_ report: MeetingSourcesReport, setting: MeetingsPreferences.Panes.SourcesOpen) -> Bool {
        if let sourcesOpen { return sourcesOpen }
        switch setting {
        case .auto: return !report.isPlain
        case .always: return true
        case .never: return false
        }
    }
}
