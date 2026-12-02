//
//  MarkdownNoteNames.swift
//  GenesisKit
//
//  The `name:` each note in a folder declares in its frontmatter, so a wikilink can name a note by it.
//

import Foundation

/// The frontmatter `name:` of every note in a folder, read once per folder and again when the folder's listing
/// changes (a note added, removed or renamed). Claude Code memory notes link each other as `[[<name>]]`, and the
/// file name often differs. A note whose `name:` changes in place keeps its old name until the folder changes.
final class MarkdownNoteNames: @unchecked Sendable {
    static let shared = MarkdownNoteNames()
    /// A folder with more notes is not read: a click must stay fast.
    static let maxNotes = 2000
    /// The head of a note that holds its frontmatter.
    static let headBytes = 4096

    private let lock = NSLock()
    private var folders: [String: (modified: Date, names: [String: String])] = [:]

    /// The first of `folders` that holds a note declaring `name` (case-insensitive), or nil.
    func note(named name: String, in folders: [URL], exists: (String) -> Bool) -> URL? {
        let key = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !key.isEmpty else { return nil }
        for folder in folders {
            guard let file = names(in: folder)[key] else { continue }
            let url = folder.appendingPathComponent(file).standardizedFileURL
            if exists(url.path) { return url }
        }
        return nil
    }

    /// Declared name (lowercased) to file name, for the notes directly in `folder`.
    func names(in folder: URL) -> [String: String] {
        let path = folder.standardizedFileURL.path
        // Not URL.resourceValues: a URL keeps the values it read once, and the folder URL lives as long as its tab.
        guard let modified = (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date
        else { return [:] }
        lock.lock()
        let cached = folders[path]
        lock.unlock()
        if let cached, cached.modified == modified { return cached.names }
        let names = Self.read(path)
        lock.lock()
        if folders.count >= 64 { folders.removeAll() }
        folders[path] = (modified, names)
        lock.unlock()
        return names
    }

    private static func read(_ folder: String) -> [String: String] {
        guard let files = try? FileManager.default.contentsOfDirectory(atPath: folder) else { return [:] }
        let notes = files.filter { $0.lowercased().hasSuffix(".md") }.sorted()
        guard notes.count <= maxNotes else { return [:] }
        var names: [String: String] = [:]
        for file in notes {
            guard let name = declaredName(of: (folder as NSString).appendingPathComponent(file)) else { continue }
            let key = name.lowercased()
            if names[key] == nil { names[key] = file }
        }
        return names
    }

    /// The `name:` of the frontmatter at the head of the note at `path`, or nil.
    static func declaredName(of path: String) -> String? {
        // O_NONBLOCK: opening a named pipe for reading must not wait for a writer, and only a regular file is read.
        let descriptor = open(path, O_RDONLY | O_NONBLOCK)
        guard descriptor >= 0 else { return nil }
        var status = stat()
        guard fstat(descriptor, &status) == 0, (status.st_mode & S_IFMT) == S_IFREG else {
            close(descriptor)
            return nil
        }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: headBytes) else { return nil }
        return declaredName(in: String(decoding: data, as: UTF8.self))
    }

    static func declaredName(in markdown: String) -> String? {
        let value = MarkdownFrontmatter.properties(in: markdown).first { $0.key == "name" }?.value
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return value?.isEmpty == false ? value : nil
    }
}
