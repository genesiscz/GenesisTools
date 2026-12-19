//
//  MarkdownDocument.swift
//  GenesisKit
//
//  One open file of the markdown window: its text, the draft, the disk watcher and the merge on a conflict.
//

import AppKit
import Combine
import SwiftUI
import UniformTypeIdentifiers


/// One open file: its text, a watcher that re-reads it after a write or an
/// atomic save (rename), and a `missing` flag once it is gone.
///
/// Editing follows the VS Code / JetBrains contract (researched 2026-09-08,
/// vault `Dev/Swift/ExternalFileChangeDetectAndMerge.md`): `text` is the disk
/// truth as last read or saved, `draft` holds unsaved edits. A clean document
/// silently follows the file. A dirty one never loses the draft: the new disk
/// content parks in `diskChange`, a save is refused until the reader picks
/// reload / keep mine / merge, and the merge is a real three-way merge with
/// `text` as the common base.
@MainActor
final class MarkdownDocument: ObservableObject, Identifiable {
    let url: URL
    @Published private(set) var text = "" {
        didSet { cachedStats = nil }
    }
    @Published private(set) var missing = false
    /// The file is on disk but is not UTF-8 text (a picture opened from a link or `genesis open`). It is shown, not
    /// edited, and it is not "gone": before, a PNG read as text failed and the tab said "File is gone".
    @Published private(set) var binary = false
    /// Unsaved edits. nil = nothing typed since the last load or save.
    @Published private(set) var draft: String? {
        didSet { cachedStats = nil }
    }
    /// The file as it is on disk now, when it changed under unsaved edits.
    @Published private(set) var diskChange: String?
    /// Conflict regions left in `draft` by the last merge, for the banner.
    @Published private(set) var mergeConflicts = 0
    @Published private(set) var saveError: String?
    /// File attributes as of the last read, for the status bar.
    @Published private(set) var modifiedAt: Date?
    @Published private(set) var byteSize = 0
    /// The file and its folder can be written, so a task box may save in place. Read with the other attributes.
    @Published private(set) var writable = true
    private var source: DispatchSourceFileSystemObject?
    /// Editors save by writing a temp file and renaming it over the old
    /// inode, and some delete first and create later. The file watcher dies
    /// with the inode, so the folder is watched too and re-arms it.
    private var folderSource: DispatchSourceFileSystemObject?

    /// The path, stored once and native (`String.nativeUTF8`): the tab bar, the selection and every lookup by id compare
    /// it, and `url.path` built a new bridged string on each read (2026-10-15: N tabs cost N² of them per tab bar pass).
    nonisolated let id: String
    let title: String

    /// A note is its bare name (`Plan.md` is "Plan"); every other file keeps its
    /// extension, so `package.json`, `sample.json` and `file.ts` stay apart from
    /// a note of the same name.
    nonisolated static func title(for url: URL) -> String {
        url.pathExtension.lowercased() == "md" ? url.deletingPathExtension().lastPathComponent : url.lastPathComponent
    }
    var folder: URL { url.deletingLastPathComponent() }

    var isDirty: Bool { draft != nil && draft != text }
    var hasDiskChange: Bool { diskChange != nil }
    /// What the editor and the preview show: the draft while there is one.
    var displayText: String { draft ?? text }

    /// Word count and reading time of `displayText`. Counted once per text
    /// change: the status bar re-renders on every scroll-spy and find update
    /// of the model, and counting walks the whole document.
    var stats: MarkdownStats {
        if let cachedStats { return cachedStats }
        let fresh = MarkdownStats.of(displayText)
        cachedStats = fresh
        return fresh
    }

    private var cachedStats: MarkdownStats?

    func edit(_ new: String) {
        draft = new
        if new == text, diskChange == nil { draft = nil }
    }

    enum SaveOutcome: Equatable {
        case saved
        case nothingToSave
        /// The file changed on disk under the draft: resolve first.
        case blockedByDiskChange
        case failed(String)
    }

    /// Writes the draft. Refused while `diskChange` is set, so an external
    /// edit is never overwritten without the reader deciding.
    @discardableResult
    func save() -> SaveOutcome {
        guard let draft, draft != text else { return .nothingToSave }
        if diskChange != nil { return .blockedByDiskChange }
        // The watcher reports on the main queue, so an external write can
        // land after the last callback and before this save. Read the file
        // again rather than trusting `diskChange` alone. A missing file is
        // fine (the save recreates it); one that exists but cannot be read is not.
        if let onDisk = try? String(contentsOf: url, encoding: .utf8) {
            if onDisk != text {
                diskChange = onDisk
                return .blockedByDiskChange
            }
        } else if FileManager.default.fileExists(atPath: url.path) {
            let message = "The file on disk could not be read, so it was not overwritten."
            saveError = message
            return .failed(message)
        }
        do {
            try draft.write(to: url, atomically: true, encoding: .utf8)
        } catch {
            // One plain sentence for the reader; the system's own wording goes to the log.
            GenesisKit.log("markdown: save of \(url.path) failed: \(error.localizedDescription)")
            let message = "The note could not be saved. Check that the file can be written and the disk has room, then save again."
            saveError = message
            return .failed(message)
        }
        saveError = nil
        missing = false
        text = draft
        MarkdownVaultSuggestions.shared.forget()
        self.draft = nil
        mergeConflicts = 0
        readAttributes()
        return .saved
    }

    /// Drop the draft and show the file as it is on disk.
    func takeDisk() {
        guard let disk = diskChange else { return }
        text = disk
        draft = nil
        diskChange = nil
        mergeConflicts = 0
    }

    /// Throw the draft away (conflict markers included) and show the file as
    /// it is on disk now. Unlike `reload`, which only follows the watcher,
    /// this works after a merge too, when `text` already equals the disk.
    func discardDraft() {
        draft = nil
        diskChange = nil
        mergeConflicts = 0
        reload()
    }

    /// Keep the draft and let the next save overwrite the disk version.
    func keepMine() {
        guard let disk = diskChange else { return }
        text = disk
        diskChange = nil
    }

    /// Three-way merge: the last loaded text is the base, the draft is ours,
    /// the disk is theirs. Clean regions combine; conflicts land in the draft
    /// as `<<<<<<< mine` / `>>>>>>> on disk` blocks to resolve by hand.
    @discardableResult
    func mergeDiskChange() -> Int {
        guard let disk = diskChange, let mine = draft else { return 0 }
        let result = TextMerge.merge(base: text, ours: mine, theirs: disk)
        draft = result.text(trailingNewline: Self.mergedTrailingNewline(base: text, ours: mine, theirs: disk))
        text = disk
        diskChange = nil
        mergeConflicts = result.conflictCount
        return result.conflictCount
    }

    /// The end-of-file newline is merged like a line: a side that changed it
    /// against the base wins, so removing it in the draft is not undone by an
    /// unrelated disk edit that still ends in one.
    static func mergedTrailingNewline(base: String, ours: String, theirs: String) -> Bool {
        let b = base.hasSuffix("\n")
        let o = ours.hasSuffix("\n")
        return o != b ? o : theirs.hasSuffix("\n")
    }

    /// Mine versus disk, for the compare view.
    var diskDiff: [TextMerge.DiffLine] {
        TextMerge.diff(old: diskChange ?? text, new: draft ?? text)
    }

    init(url: URL) {
        self.url = url
        id = url.path.nativeUTF8
        title = Self.title(for: url).nativeUTF8
        reload()
        watch()
        watchFolder()
    }

    deinit {
        source?.cancel()
        folderSource?.cancel()
    }

    /// What the file was when its text was last read, taken before the read: a write that lands during the read
    /// gives a later stamp, so it is never missed.
    private var readStamp: FileStamp?

    /// The identity of a file's content and of its attributes, from one `stat`.
    private struct FileStamp: Equatable {
        var inode: UInt64
        var size: Int64
        var modified: Int64
        var changed: Int64
        var mode: UInt16
        var owner: UInt32

        init?(_ url: URL) {
            var info = stat()
            guard stat(url.path, &info) == 0 else { return nil }
            inode = UInt64(info.st_ino)
            size = Int64(info.st_size)
            modified = Int64(info.st_mtimespec.tv_sec) * 1_000_000_000 + Int64(info.st_mtimespec.tv_nsec)
            changed = Int64(info.st_ctimespec.tv_sec) * 1_000_000_000 + Int64(info.st_ctimespec.tv_nsec)
            mode = UInt16(info.st_mode)
            owner = UInt32(info.st_uid)
        }

        func sameContent(as other: FileStamp) -> Bool {
            inode == other.inode && size == other.size && modified == other.modified
        }
    }

    /// The file's watcher fired. Most events change no byte: a sync client or Spotlight writes an extended
    /// attribute, and each one used to read the whole file again on the main thread (18 ms a tab switch on a
    /// 1.1 MB note in a synced folder, 2026-12-07). One `stat` says what the event was: nothing (no work), the
    /// attributes alone (the dates and the write access are read again), or the content (the file is read). A write
    /// is always read: a writer can put the old size and modification time back, and the stamp would call it unchanged.
    private func diskEvent(_ flags: DispatchSource.FileSystemEvent) {
        RenderProbe.hit("md.doc.diskEvent")
        guard flags.isDisjoint(with: [.write, .extend]), !missing, !binary, let last = readStamp, let now = FileStamp(url) else {
            reload()
            return
        }
        if now == last { return }
        if now.sameContent(as: last) {
            readStamp = now
            readAttributes()
            return
        }
        reload()
    }

    func reload() {
        RenderProbe.hit("md.doc.reload")
        readStamp = FileStamp(url)
        // Each of these is published: the watcher fires for a touch that changes nothing, and a value set to itself
        // still ran the pane, the tab and the status bar again (five times a reload, 2026-12-07).
        guard let loaded = try? String(contentsOf: url, encoding: .utf8) else {
            let exists = FileManager.default.fileExists(atPath: url.path)
            if binary != exists { binary = exists }
            if missing == exists { missing = !exists }
            if binary { readAttributes() }
            return
        }
        if missing { missing = false }
        if binary { binary = false }
        readAttributes()
        // The app's own save, or a touch without a content change: nothing
        // to report. Content, not mtime, is what tells an own write from an
        // external one. A change parked earlier is gone from disk again (the
        // other editor went back to the base), so it is dropped too.
        if loaded == text {
            if diskChange != nil { diskChange = nil }
            return
        }
        if isDirty {
            diskChange = loaded
        } else {
            text = loaded
            draft = nil
            diskChange = nil
        }
    }

    private func readAttributes() {
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        let modified = attrs?[.modificationDate] as? Date
        if modifiedAt != modified { modifiedAt = modified }
        let size = (attrs?[.size] as? NSNumber)?.intValue ?? text.utf8.count
        if byteSize != size { byteSize = size }
        // The rename of an atomic write needs the folder, the file itself needs write access too.
        let real = url.resolvingSymlinksInPath()
        let canWrite = FileManager.default.isWritableFile(atPath: real.path)
            && FileManager.default.isWritableFile(atPath: real.deletingLastPathComponent().path)
        if writable != canWrite { writable = canWrite }
    }

    // MARK: Task boxes

    enum TaskOutcome: Equatable {
        /// The file on disk has the new state.
        case saved
        /// The unsaved draft has it; the file does not yet.
        case drafted
        /// The item already had that state.
        case unchanged
        /// The item is no longer in the file (its text changed or it was removed).
        case notFound
        /// This many items have its text, so none was changed.
        case ambiguous(Int)
        /// The write failed: the system's words.
        case failed(String)

        /// The document now shows the state the reader asked for.
        var applied: Bool {
            switch self {
            case .saved, .drafted, .unchanged: true
            case .notFound, .ambiguous, .failed: false
            }
        }
    }

    /// Why a task box on this note's page cannot change it, as the box's tooltip; nil = it can.
    func taskLock(_ clicks: MarkdownTaskClicks) -> String? {
        if clicks == .readOnly { return "Task boxes are read-only. Settings, Task lists turns them on." }
        if missing || binary { return "This file cannot be changed here." }
        if !writable { return "This file is read-only, so its tasks cannot be checked off here." }
        return nil
    }

    /// Sets one task's box. With `saveAtOnce` and nothing unsaved, the file is written at once off the main thread
    /// (`MarkdownTaskFile`), then read again the way the watcher reads it, so the page and the editor follow. With
    /// unsaved edits, a disk change waiting in the banner, or `saveAtOnce` off, the draft gets the change and the
    /// file waits for ⌘S. `done` runs on the main thread.
    func setTask(_ target: MarkdownTaskTarget, saveAtOnce: Bool, done: @escaping (TaskOutcome) -> Void) {
        guard saveAtOnce, !isDirty, diskChange == nil else {
            done(setTaskInDraft(target))
            return
        }
        let url = url
        MarkdownTaskFile.queue.async {
            let result = MarkdownTaskFile.apply(target, to: url)
            DispatchQueue.main.async { [weak self] in
                // The same read as the watcher's: a clean note takes the new text, a note typed into meanwhile parks
                // it in the banner. Either way the page never shows a state the file does not have.
                self?.reload()
                switch result {
                case .saved: done(.saved)
                case .unchanged: done(.unchanged)
                case .notFound: done(.notFound)
                case .ambiguous(let count): done(.ambiguous(count))
                case .failed(let message): done(.failed(message))
                }
            }
        }
    }

    private func setTaskInDraft(_ target: MarkdownTaskTarget) -> TaskOutcome {
        let bytes = Array(displayText.utf8)
        switch MarkdownTaskList.locate(target, in: bytes) {
        case .notFound: return .notFound
        case .ambiguous(let count): return .ambiguous(count)
        case .atLine(let item), .moved(let item):
            guard let changed = MarkdownTaskList.setting(item, checked: target.checked, in: bytes) else { return .unchanged }
            edit(String(decoding: changed, as: UTF8.self))
            return .drafted
        }
    }

    private func watch() {
        source?.cancel()
        source = nil
        let fd = open(url.path, O_EVTONLY)
        guard fd >= 0 else { return }
        let src = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .extend, .rename, .delete, .attrib],
            queue: .main
        )
        src.setEventHandler { [weak self] in
            guard let self else { return }
            let flags = self.source?.data ?? []
            self.diskEvent(flags)
            if flags.contains(.rename) || flags.contains(.delete) {
                // The descriptor now points at the dead inode. Drop it; the
                // folder watcher re-arms once the path exists again.
                self.source?.cancel()
                self.source = nil
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
                    self?.rearmIfNeeded()
                }
            }
        }
        src.setCancelHandler { close(fd) }
        src.resume()
        source = src
    }

    private func watchFolder() {
        let fd = open(folder.path, O_EVTONLY)
        guard fd >= 0 else { return }
        let src = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write], queue: .main)
        src.setEventHandler { [weak self] in self?.rearmIfNeeded() }
        src.setCancelHandler { close(fd) }
        src.resume()
        folderSource = src
    }

    /// A directory entry changed: if our file is back (or new) and unwatched,
    /// watch it again and read it.
    private func rearmIfNeeded() {
        guard source == nil, FileManager.default.fileExists(atPath: url.path) else { return }
        watch()
        reload()
    }
}
