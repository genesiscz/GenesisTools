import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// The export, and what `tools recorder check` finds before it.
extension EditorModel {
    /// ⌥⌘S: the frame at the playhead at the export's full size, every look drawn, as a PNG (a thumbnail, a README
    /// picture). The same frame `movie.poster()` and `--still --full` write.
    func saveFrame() {
        let at = clock.outUs
        let panel = NSSavePanel()
        panel.title = "Save Frame as Picture"
        panel.allowedContentTypes = [.png]
        panel.nameFieldStringValue = "\(EditExporter.defaultName(for: project))-\(formatClock(at).replacingOccurrences(of: ":", with: "."))-poster.png"
        panel.directoryURL = URL(fileURLWithPath: project.source.video).deletingLastPathComponent()
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let snapshot = project
        Task { [weak self] in
            guard let self else { return }
            do {
                let image = try await stillFrame(project: snapshot, atOutput: at, zoom: self.zoom, maxHeight: snapshot.export.maxHeight,
                                                 size: snapshot.export.size)
                guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
                    throw NSError(domain: "recorder", code: 70, userInfo: [NSLocalizedDescriptionKey: "the frame could not be encoded"])
                }
                try png.write(to: url)
                HubPerf.log("recorder.frame: \(url.path) \(image.width)×\(image.height)")
                self.show("Saved \(url.lastPathComponent) (\(image.width) × \(image.height)).", error: false)
                PathOpener.reveal(url.path)
            } catch {
                self.show("The frame could not be saved: \(error.localizedDescription)", error: true)
            }
        }
    }

    /// A save panel for the export's file, starting at the current one; the choice goes into `export.output`.
    func chooseExportFile() {
        let format = project.export.format ?? .mp4
        let current = EditExporter.outputURL(for: project, format: format)
        let panel = NSSavePanel()
        panel.title = "Export to"
        panel.nameFieldStringValue = current.lastPathComponent
        panel.directoryURL = current.deletingLastPathComponent()
        panel.allowedContentTypes = [UTType(filenameExtension: format.rawValue) ?? .movie]
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let url = panel.url else { return }
        setExport { $0.output = url.path }
        HubPerf.log("recorder.export: output set to \(url.path)")
    }

    func setExport(_ change: (inout EditProject.ExportSettings) -> Void) {
        self.change { change(&$0.export) }
    }
    var canCancelExport: Bool { exportTask != nil }

    func cancelExport() {
        exportCancelled = true
    }

    /// Where an export renders: an MP4 here (fast, with progress and Cancel), unless the sound is cleaned, which only
    /// `tools recorder export` does (`withDenoisedSource` in src/recorder/lib/edit.ts); a GIF or WebM always there.
    enum ExportRoute: Equatable {
        case window
        case tools(EditProject.ExportFormat)
    }

    nonisolated static func exportRoute(_ project: EditProject) -> ExportRoute {
        let format = project.export.format ?? .mp4
        return format != .mp4 || project.audio.denoise != nil ? .tools(format) : .window
    }

    /// What the window's MP4 export renders: the edit, or for a marked part a trimmed copy (the edit itself stays
    /// whole). R4 9 intro and end cards: a part is a clip of the movie, without the cards around it, as `exportAs` in
    /// src/recorder/lib/edit.ts makes it for the CLI, the REPL and the window's other formats. TimelineMap.part keeps
    /// the cards, as partOf does there, so they go here; a part that keeps no clip exports the whole edit.
    nonisolated static func exportedProject(_ project: EditProject, part: (fromUs: Int64, toUs: Int64)?) -> EditProject {
        guard let part, var trimmed = TimelineMap.part(project, fromOut: part.fromUs, toOut: part.toUs) else { return project }
        trimmed.cards = nil
        return trimmed
    }

    /// The key in the bar and ⌘E: the page first, because it says what to look at before, and what comes out. On the page
    /// the export starts.
    func openExportOrStart() {
        if tool == .export { export() } else { tool = .export }
    }

    func export() {
        guard exportProgress == nil, !exportWaiting else { return }
        HubMainBusy.measure("recorder.export.start")
        exportWaiting = true
        afterGesturesSaved { [weak self] saved in
            guard let self else { return }
            self.exportWaiting = false
            if saved { self.exportSavedProject() }
        }
    }

    private func exportSavedProject() {
        let project = project
        if case let .tools(format) = Self.exportRoute(project) {
            exportThroughTools(format)
            return
        }
        let part = exportPart
        let hasMarkers = !markers.isEmpty
        let rendered = Self.exportedProject(project, part: part)
        let facts = sourceAudioFacts
        // A part takes its own `-part-<from>-<to>` name, so it never lands on the whole edit's file name.
        let url = EditExporter.outputURL(for: project, part: part)
        // The revision the export renders, for the export ledger; nil while the edit has no file yet.
        let editFile = store.url
        let revision: Int? = FileManager.default.fileExists(atPath: editFile.path) ? project.revision : nil
        exportProgress = 0
        exportCancelled = false
        exportTask = Task { [weak self] in
            defer { self?.exportTask = nil }
            do {
                let result = try await EditExporter.export(project: rendered, to: url, audioFacts: facts,
                                                           isCancelled: { self?.exportCancelled ?? true }) { progress in
                    self?.exportProgress = progress
                }
                HubPerf.log("recorder.export: \(result.url.path) \(ByteFormat.file(result.bytes)) in \(String(format: "%.1f", result.seconds)) s")
                // Copy Movie and a drag hand out only an export of the edit as it is now; a part is never the movie.
                if part == nil {
                    let folder = editFile.deletingLastPathComponent()
                    let exported = result.url
                    // Off the main thread: the ledger's lock waits while a CLI export records its own entry.
                    do { try await Task.detached { try ExportLedger.record(exported, revision: revision, in: folder) }.value } catch {
                        HubPerf.log("recorder.export: the export ledger was not written: \(error.localizedDescription)")
                    }
                }
                // Busy until the ledger is written: from here to the task's end nothing waits, so a second export
                // cannot start while this task still owns `exportTask` and its deferred cleanup clears it.
                self?.exportProgress = nil
                self?.showExport("Exported \(result.url.lastPathComponent) (\(ByteFormat.file(result.bytes)), \(String(format: "%.1f", result.seconds)) s).",
                                 warnings: result.warnings)
                self?.finishExport(result.url, part: part, of: project, hasMarkers: hasMarkers)
                self?.reveal(result.url)
            } catch is CancellationError {
                self?.exportProgress = nil
                HubPerf.log("recorder.export cancelled: \(url.path)")
                self?.show("Export cancelled; no file was written.", error: false)
            } catch {
                self?.exportProgress = nil
                HubPerf.log("recorder.export failed: \(error.localizedDescription)")
                self?.show(error.localizedDescription, error: true)
            }
        }
    }

    /// After the window's export: the subtitle file and the markers as chapters, by `tools recorder finish` (the same
    /// step the CLI and the REPL run); an export through `tools recorder export` (a GIF, a WebM, an MP4 with cleaned
    /// sound) gets it from that command itself.
    /// Both are made from `exported`, the edit that the movie was rendered from: the file may have moved on since.
    func finishExport(_ movie: URL, part: (fromUs: Int64, toUs: Int64)?, of exported: EditProject, hasMarkers: Bool) {
        guard exported.export.subtitles != nil || (exported.export.chapters != false && hasMarkers) else { return }
        let scratch = FileManager.default.temporaryDirectory.appendingPathComponent("recorder-finish-\(UUID().uuidString)")
        let snapshot = scratch.appendingPathComponent("export.edit.json")
        do {
            try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
            try exported.encoded().write(to: snapshot)
        } catch {
            HubPerf.log("recorder.export: the exported edit could not be written: \(error.localizedDescription)")
            show("Exported, but without subtitles and chapters: \(error.localizedDescription)", error: true)
            return
        }
        var argv = ["recorder", "finish", snapshot.path, movie.path]
        if let part {
            argv += ["--from", String(format: "%.3f", Double(part.fromUs) / 1_000_000), "--to", String(format: "%.3f", Double(part.toUs) / 1_000_000)]
        }
        runToolsCommand(argv) { [weak self] status, stdout, stderr in
            try? FileManager.default.removeItem(at: scratch)
            let warning = stderr.split(separator: "\n").last.map(String.init)
            HubPerf.log("recorder.export: finish exit \(status) \(stdout.split(separator: "\n").last.map(String.init) ?? "")")
            if status != 0 || warning != nil {
                self?.show("Exported, but: \(warning ?? "exit \(status)")", error: true)
            }
        }
    }

    /// One finding of `tools recorder check` (the same check as the REPL's movie.check()).
    struct EditIssue: Decodable, Equatable, Identifiable {
        let severity: String
        let item: String
        let message: String
        let fix: String?
        /// Source seconds.
        let at: Double?
        let target: Target?
        let action: Action?
        /// The action's ops as JSON for `tools recorder apply`, kept from the check's answer as it came.
        var actionOps: String?
        var id: String { item + message }
        var mustFix: Bool { severity == "fix" }

        enum CodingKeys: String, CodingKey {
            case severity, item, message, fix, at, target, action
        }

        struct Action: Decodable, Equatable {
            let label: String
        }

        struct Target: Decodable, Equatable {
            let list: String
            let id: String
        }

        /// The editor's selection for the item it names.
        var selection: EditorSelection? {
            guard let target else { return nil }
            switch target.list {
            case "zooms": return .zoom(target.id)
            case "redactions": return .redaction(target.id)
            case "texts": return .text(target.id)
            case "shapes": return .shape(target.id)
            default: return nil
            }
        }
    }

    /// Removes the item an issue names (one undo step), as its fix does in the REPL.
    /// Runs every fix the check offers in one save and one undo step (`tools recorder fix`, the REPL's movie.fix()).
    func fixAll() {
        movie("fix", argv: ["recorder", "fix", store.url.path]) { [weak self] result, stdout in
            guard let self else { return }
            switch result {
            case let .success(value):
                // The answer counts what it fixed, a fix that made a new issue and its fix included.
                let fixed = ((value as? [String: Any])?["fixed"] as? [Any])?.count
                    ?? stdout.split(separator: "\n").last.flatMap { line in
                        (try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])?["fixed"] as? [Any]
                    }?.count
                self.show(Self.fixAllNotice(fixed: fixed), error: false)
            case let .failure(failure): self.show("Fix all did not work: \(failure.reason)", error: true)
            }
        }
    }

    /// What Fix all says: the count it fixed, or that no fix changed the edit (nothing was saved, so ⌘Z has nothing).
    nonisolated static func fixAllNotice(fixed: Int?) -> String {
        switch fixed {
        case 0?: "Nothing to fix: no fix the check offers changes the edit."
        case let count?: "Fixed \(Plural.count(count, "thing")). ⌘Z undoes them all."
        case nil: "Fixed. ⌘Z undoes it."
        }
    }

    /// What an issue's action says once it ran: done, or that the edit stayed the same (no new undo step).
    nonisolated static func actionNotice(label: String, changed: Bool) -> String {
        changed ? "\(label): done. ⌘Z undoes it." : "\(label) changed nothing."
    }

    /// Runs the edit ops the check gave an issue (`tools recorder apply`, the REPL's fix), then takes the saved edit,
    /// so ⌘Z undoes it as one step.
    func runAction(_ issue: EditIssue) {
        guard let ops = issue.actionOps, let label = issue.action?.label else { return }
        let revision = project.revision
        applyOps(ops) { [weak self] result in
            guard let self else { return }
            if case let .failure(failure) = result {
                self.show("\(label) did not work: \(failure.reason)", error: true)
                return
            }
            if let selection = issue.selection { self.selection = selection }
            self.show(Self.actionNotice(label: label, changed: self.project.revision != revision), error: false)
        }
    }

    func remove(_ issue: EditIssue) {
        guard let selection = issue.selection else { return }
        self.selection = selection
        deleteSelection()
    }

    nonisolated private struct CheckAnswer: Decodable {
        let ok: Bool
        let issues: [EditIssue]
    }

    /// Runs the check once per saved revision; the Export tab calls it after the edit has rested for a moment.
    func refreshIssues() {
        let revision = project.revision
        guard checkedRevision != revision else { return }
        checkedRevision = revision
        checkFailure = nil
        movie("check", argv: ["recorder", "check", store.url.path], timeout: 60) { [weak self] result, stdout in
            guard let self, self.project.revision == revision else { return }
            let data: Data? = switch result {
            case let .success(value?) where JSONSerialization.isValidJSONObject(value): try? JSONSerialization.data(withJSONObject: value)
            case .success: stdout.split(separator: "\n").last.flatMap { $0.data(using: .utf8) }
            case .failure: nil
            }
            guard let data, let issues = Self.issues(fromCheck: data) else {
                let reason = if case let .failure(failure) = result { failure.reason } else { "The check gave no answer that can be read." }
                HubPerf.log("recorder.check failed: \(reason)")
                // An old list would describe an earlier edit.
                self.issues = []
                self.issuesRevision = revision
                self.checkFailure = reason
                self.checkedRevision = nil
                return
            }
            self.issues = issues
            self.issuesRevision = revision
        }
    }

    /// The issues of a `tools recorder check` answer. Each action's ops go back to `tools recorder apply` as they
    /// came, so they are kept as raw JSON beside the decoded issue.
    nonisolated static func issues(fromCheck data: Data) -> [EditIssue]? {
        let span = HubPerf.begin("recorder.export.issues", "\(data.count) bytes")
        defer { span.end() }
        guard let answer = try? JSONDecoder().decode(CheckAnswer.self, from: data) else { return nil }
        let raw = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["issues"] as? [[String: Any]]
        return answer.issues.enumerated().map { index, issue in
            var issue = issue
            let entry = raw.flatMap { index < $0.count ? $0[index] : nil }
            if let ops = (entry?["action"] as? [String: Any])?["ops"],
               let opsData = try? JSONSerialization.data(withJSONObject: ops, options: [.sortedKeys]) {
                issue.actionOps = String(data: opsData, encoding: .utf8)
            }
            return issue
        }
    }

    static let revealAfterExportKey = "recorder.export.revealInFinder"

    /// Off by default: an export puts its file on the clipboard (to paste into a chat or a mail) only when asked.
    static let copyAfterExportKey = "recorder.export.copyToClipboard"

    private func reveal(_ url: URL) {
        if UserDefaults.standard.flag(Self.copyAfterExportKey, false) {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.writeObjects([url as NSURL])
            HubPerf.log("recorder.export: copied \(url.lastPathComponent) to the clipboard")
        }
        let reveal = UserDefaults.standard.flag(Self.revealAfterExportKey, true)
        if reveal { PathOpener.reveal(url.path) }
    }

    /// A GIF, a WebM or an MP4 with cleaned sound: the CLI renders with this same renderer (from the cleaned copy of
    /// the movie when noise reduction is on) and converts with ffmpeg, then prints `{ ok, path }`.
    private func exportThroughTools(_ format: EditProject.ExportFormat) {
        exportProgress = 0
        show(format == .mp4 ? "Exporting an MP4 with the cleaned sound…" : "Exporting a \(format.title)…", error: false)
        var argv = ["recorder", "export", store.url.path, "--format", format.rawValue, "--json"]
        var params: [String: Any] = ["format": format.rawValue]
        if let part = exportPart {
            argv += ["--from", String(format: "%.3f", Double(part.fromUs) / 1_000_000), "--to", String(format: "%.3f", Double(part.toUs) / 1_000_000)]
            params["from"] = EditOpDiff.seconds(part.fromUs)
            params["to"] = EditOpDiff.seconds(part.toUs)
        }
        movie("export", params, argv: argv, timeout: 60 * 60) { [weak self] result, stdout in
            guard let self else { return }
            self.exportProgress = nil
            let answer: [String: Any]? = switch result {
            case let .success(value?): value as? [String: Any]
            default: (stdout.split(separator: "\n").last.flatMap { $0.data(using: .utf8) })
                .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            }
            guard let path = answer?["path"] as? String else {
                let reason: String = if case let .failure(failure) = result { failure.reason } else { (answer?["error"] as? String) ?? "no movie was written" }
                self.show("The \(format.title) export failed: \(reason)", error: true)
                return
            }
            let bytes = (answer?["bytes"] as? NSNumber)?.int64Value ?? 0
            HubPerf.log("recorder.export: \(path) \(ByteFormat.file(bytes)) as \(format.rawValue)")
            self.showExport("Exported \(URL(fileURLWithPath: path).lastPathComponent) (\(ByteFormat.file(bytes))).",
                            warnings: answer?["warnings"] as? [String] ?? [])
            self.reveal(URL(fileURLWithPath: path))
        }
    }

    private func showExport(_ text: String, warnings: [String]) {
        show(([text] + warnings).joined(separator: "\n"), error: !warnings.isEmpty)
    }
}
