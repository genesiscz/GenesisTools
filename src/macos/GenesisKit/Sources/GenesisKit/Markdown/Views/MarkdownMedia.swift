//
//  MarkdownMedia.swift
//  GenesisKit
//
//  Images and JSON files a rendered note references. The page lives on the
//  `genres://asset/` origin, so `![](x.webp)` and `![[x.webp]]` resolved against
//  the bundled assets and never showed. Swift now reads the references out of
//  the document itself, resolves each with Obsidian's rules (the note's folder,
//  the vault root, the configured attachment folder, then a vault-wide name
//  lookup), and hands the page an opaque `gnmedia://m/<token>` for each file it
//  found. The scheme handler serves only those tokens: the page can never name
//  a path, and a file must sit inside the vault or under the note's folder
//  after symlinks are resolved.
//

import Foundation
import WebKit

enum MarkdownMedia {
    static let scheme = "gnmedia"

    enum Kind: String {
        case image, json
    }

    /// The image types the page may show. SVG is served with its own
    /// `default-src 'none'` policy, and an `<img>` never runs its script anyway.
    static let imageTypes: [String: String] = [
        "webp": "image/webp", "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
        "gif": "image/gif", "avif": "image/avif", "svg": "image/svg+xml",
    ]

    /// Picture types the viewer does not show. A note that embeds one is told so, instead of "not found".
    static let otherPictureTypes: Set<String> = ["bmp", "tif", "tiff", "heic", "heif", "ico", "jp2", "jxl", "psd", "raw"]

    static let maxImageBytes = 64 * 1024 * 1024
    static let maxJSONBytes = 2 * 1024 * 1024

    static func kind(ofExtension ext: String) -> Kind? {
        let ext = ext.lowercased()
        if imageTypes[ext] != nil { return .image }
        if ext == "json" { return .json }
        return nil
    }

    /// One reference as the document wrote it, and whether it was an embed.
    struct Reference: Hashable {
        let key: String
        let embed: Bool
    }

    /// The lookup key both sides agree on: trimmed, `<…>` and `#fragment`
    /// removed, percent-decoded. The page computes the same thing from the
    /// `src` / `href` markdown-it emits (which percent-encodes spaces).
    static func key(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("<"), s.hasSuffix(">") {
            s = String(s.dropFirst().dropLast())
        }
        if !s.lowercased().hasPrefix("file:"), let hash = s.firstIndex(of: "#") {
            s = String(s[..<hash])
        }
        return (s.removingPercentEncoding ?? s).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // `![[x.webp\|200]]` is how a note writes the size inside a table cell: the backslash before the pipe is no part
    // of the name, or the page asks for `x.webp` and finds no picture under that key.
    private static let wikilinkPattern = try! NSRegularExpression(
        pattern: #"(!?)\[\[([^\]\|#]+?)\\?(?:#[^\]\|]*)?(?:\|[^\]]*)?\]\]"#)
    // The destination may hold one level of balanced parentheses (`photo(1).png`), as markdown-it reads it, and a
    // label one level of balanced brackets. Images and links are separate passes: in `[![a](small.png)](full.png)`
    // the link's label holds the image, and one combined pass consumed the image inside the link's match.
    private static let label = #"\[(?:[^\[\]\\]|\\.|\[(?:[^\[\]\\]|\\.)*\])*\]"#
    private static let destination = #"\(\s*(<[^>\n]*>|(?:[^()\s\\]|\\.|\((?:[^()\s\\]|\\.)*\))+)"#
    private static let imagePattern = try! NSRegularExpression(pattern: "!" + label + destination)
    private static let linkPattern = try! NSRegularExpression(pattern: #"(?<![!\\])"# + label + destination)
    private static let definitionPattern = try! NSRegularExpression(
        pattern: #"(?m)^ {0,3}\[[^\]\n]+\]:\s*(<[^>\n]*>|\S+)"#)
    private static let htmlImagePattern = try! NSRegularExpression(
        pattern: #"(?i)<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#)

    /// Every image or JSON reference in the body: `![[x.webp|600]]`,
    /// `![](a/x.png)`, `[data](x.json)`, `[[x.json]]`, `[ref]: x.png`, and
    /// `<img src="x.png">`. A remote URL is not a reference (the page loads it).
    ///
    /// `includingUnsupported` also lists a picture the viewer cannot show (`![](shot.heic)`, `![[scan.tiff]]`), so the
    /// page can say why instead of "not found": any extension counts for the `![]()` and `<img>` forms, and the types
    /// in `otherPictureTypes` for `![[…]]`.
    static func references(in markdown: String, includingUnsupported: Bool = false) -> [Reference] {
        let ns = markdown as NSString
        let range = NSRange(location: 0, length: ns.length)
        var out: [Reference] = []
        var seen = Set<Reference>()
        func add(_ raw: String, embed: Bool, anyPicture: Bool = true) {
            let k = key(raw)
            guard !k.isEmpty, !isRemote(k) else { return }
            let ext = (k as NSString).pathExtension.lowercased()
            guard let kind = kind(ofExtension: ext) else {
                if includingUnsupported, embed, anyPicture || otherPictureTypes.contains(ext) {
                    let ref = Reference(key: k, embed: true)
                    if seen.insert(ref).inserted { out.append(ref) }
                }
                return
            }
            // A plain link to an image stays a link; only its embed is a picture.
            guard embed || kind == .json else { return }
            let ref = Reference(key: k, embed: embed)
            if seen.insert(ref).inserted { out.append(ref) }
        }
        func group(_ m: NSTextCheckingResult, _ i: Int) -> String? {
            let r = m.range(at: i)
            return r.location == NSNotFound ? nil : ns.substring(with: r)
        }
        for m in wikilinkPattern.matches(in: markdown, range: range) {
            if let target = group(m, 2) { add(target, embed: group(m, 1) == "!", anyPicture: false) }
        }
        for m in imagePattern.matches(in: markdown, range: range) {
            if let target = group(m, 1) { add(target, embed: true) }
        }
        for m in linkPattern.matches(in: markdown, range: range) {
            if let target = group(m, 1) { add(target, embed: false) }
        }
        // A definition may be used as `![x][ref]` or `[x][ref]`; either is allowed.
        for m in definitionPattern.matches(in: markdown, range: range) {
            if let target = group(m, 1) { add(target, embed: true) }
        }
        for m in htmlImagePattern.matches(in: markdown, range: range) {
            if let target = group(m, 1) ?? group(m, 2) ?? group(m, 3) { add(target, embed: true) }
        }
        return out
    }

    /// Bare file names that markdown-it's linkify reads as web addresses: `Plan.md`, `deploy.sh`, `main.py` and
    /// `lib.rs` end in a country domain (`.md` is Moldova), so prose that names a file became a link to
    /// `http://plan.md`. The page links such a name only when it is in the map as a `file` this note can open
    /// (`MarkdownMediaRegistry.update`), and then as a relative link; otherwise it stays text (Martin, 2026-11-01).
    /// `.zip` and `.mov` are real domains too and get the same rule.
    static let bareFileNamePattern = try! NSRegularExpression(
        pattern: #"(?<![\p{L}\p{N}_./:@~-])[\p{L}\p{N}_][\p{L}\p{N}_.-]*\.(?:md|sh|py|rs|pl|pm|cc|mm|ml|ps|so|tf|zip|mov)(?![\p{L}\p{N}_-])"#,
        options: [.caseInsensitive])

    /// What a render needs from the text, remembered for the last few texts: the same note renders again when the
    /// vault's file index arrives, when a setting changes, and on a switch back to a tab whose page was not kept. The
    /// five reference patterns took 30 ms on a 1.1 MB note.
    static func scan(_ markdown: String) -> (references: [Reference], fileNames: [String]) {
        scanLock.lock()
        // Byte for byte: `==` calls two spellings of one letter (`é`, `e` and a combining accent) equal, and the
        // page looks a file name up by the spelling its own note uses.
        let hit = scanMemory.first { sameBytes($0.text, markdown) }
        scanLock.unlock()
        if let hit { return (hit.references, hit.fileNames) }
        let found = (references(in: markdown, includingUnsupported: true), bareFileNames(in: markdown))
        scanLock.lock()
        scanMemory.append((markdown, found.0, found.1))
        if scanMemory.count > 4 { scanMemory.removeFirst() }
        scanLock.unlock()
        return found
    }

    private static func sameBytes(_ a: String, _ b: String) -> Bool {
        let count = a.utf8.count
        guard count == b.utf8.count else { return false }
        guard count > 0 else { return true }
        let compared = a.utf8.withContiguousStorageIfAvailable { left in
            b.utf8.withContiguousStorageIfAvailable { right in memcmp(left.baseAddress!, right.baseAddress!, count) == 0 }
        }
        return (compared ?? nil) ?? a.utf8.elementsEqual(b.utf8)
    }

    private static let scanLock = NSLock()
    private nonisolated(unsafe) static var scanMemory: [(text: String, references: [Reference], fileNames: [String])] = []

    /// Every bare file name of that kind in the body, once each, at most 200.
    ///
    /// A scan of the bytes that finds what `bareFileNamePattern` finds (the pattern stays as the definition and as
    /// the tests' reference). The pattern itself took 90 ms on a 1.1 MB note, on the main thread of every render
    /// (2026-12-07): it tries a match at each word. The scan walks each run of name characters once: a run counts
    /// when it starts with a letter, a digit or `_` and nothing of `/ : @ ~` stands before it, and the name is its
    /// longest start that ends in one of the extensions, at the run's end or before a dot.
    static func bareFileNames(in markdown: String) -> [String] {
        var text = markdown
        return text.withUTF8 { bytes in
            var seen = Set<String>()
            var out: [String] = []
            let count = bytes.count
            var index = 0
            var before = NameByte.other
            while index < count {
                let (kind, width) = nameByte(bytes, index)
                guard kind == .start || kind == .inner else {
                    before = kind
                    index += width
                    continue
                }
                let start = index
                var end = index + width
                while end < count {
                    let (next, nextWidth) = nameByte(bytes, end)
                    guard next == .start || next == .inner else { break }
                    end += nextWidth
                }
                if kind == .start, before == .other, let stop = bareFileNameEnd(bytes, start, end) {
                    let name = String(decoding: UnsafeBufferPointer(rebasing: bytes[start..<stop]), as: UTF8.self)
                    if seen.insert(name).inserted {
                        out.append(name)
                        if out.count == 200 { return out }
                    }
                }
                before = .inner
                index = end
            }
            return out
        }
    }

    /// What a character is to a bare file name: `start` may begin one (a letter, a digit, `_`), `inner` may only
    /// continue one (`.`, `-`), `blocker` before a name makes it part of a path, an address or a URL.
    private enum NameByte { case other, start, inner, blocker }

    private static let bareFileExtensions: [[UInt8]] = ["md", "sh", "py", "rs", "pl", "pm", "cc", "mm", "ml", "ps", "so", "tf", "zip", "mov"]
        .map { Array($0.utf8) }

    private static func nameByte(_ bytes: UnsafeBufferPointer<UInt8>, _ index: Int) -> (NameByte, Int) {
        let byte = bytes[index]
        if byte < 0x80 {
            switch byte {
            case 0x30...0x39, 0x41...0x5A, 0x61...0x7A, 0x5F: return (.start, 1)
            case 0x2E, 0x2D: return (.inner, 1)
            case 0x2F, 0x3A, 0x40, 0x7E: return (.blocker, 1)
            default: return (.other, 1)
            }
        }
        let width = byte >= 0xF0 ? 4 : byte >= 0xE0 ? 3 : byte >= 0xC0 ? 2 : 1
        guard width > 1, index + width <= bytes.count else { return (.other, 1) }
        var value = UInt32(byte) & (width == 2 ? 0x1F : width == 3 ? 0x0F : 0x07)
        for offset in 1..<width {
            value = value << 6 | UInt32(bytes[index + offset] & 0x3F)
        }
        guard let scalar = Unicode.Scalar(value) else { return (.other, width) }
        switch scalar.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
             .decimalNumber, .letterNumber, .otherNumber:
            return (.start, width)
        default:
            return (.other, width)
        }
    }

    /// Where the name in the run `start..<end` stops: after the last `.ext` that the run's end or a dot follows.
    private static func bareFileNameEnd(_ bytes: UnsafeBufferPointer<UInt8>, _ start: Int, _ end: Int) -> Int? {
        var dot = end - 3
        while dot > start {
            defer { dot -= 1 }
            guard bytes[dot] == 0x2E else { continue }
            for ext in bareFileExtensions {
                let stop = dot + 1 + ext.count
                guard stop <= end, stop == end || bytes[stop] == 0x2E else { continue }
                var same = true
                for offset in 0..<ext.count where bytes[dot + 1 + offset] | 0x20 != ext[offset] {
                    same = false
                    break
                }
                if same { return stop }
            }
        }
        return nil
    }

    static func isRemote(_ key: String) -> Bool {
        guard let colon = key.range(of: #"^[a-zA-Z][a-zA-Z0-9+.-]*:"#, options: .regularExpression) else { return false }
        return key[colon].lowercased() != "file:"
    }

    /// Where the document lives, for resolving and for the containment check.
    struct Context: Equatable {
        var folder: URL
        var vaultRoot: URL?
        /// Folders the reader allowed in Settings (`GenesisKitMarkdownConfiguration.pictureFolders`): pictures under
        /// them show like those in the vault. Empty by default.
        var extraRoots: [URL] = []
    }

    /// The file a reference points at, or nil when it does not exist, is not an
    /// allowed type, or resolves (symlinks included) outside both the vault and
    /// the document's folder.
    static func resolve(_ key: String, in context: Context, index: VaultFileIndex? = nil) -> URL? {
        for candidate in candidates(key, in: context, attachmentFolder: index?.attachmentFolder) {
            if let url = admitted(candidate, in: context) { return url }
        }
        // Obsidian's shortest-path form: only the name (or a path tail) is written.
        guard let index, let vault = context.vaultRoot, !key.hasPrefix("/"), !key.hasPrefix("~"),
              !key.lowercased().hasPrefix("file:") else { return nil }
        for path in index.lookup(key) {
            if let url = admitted(vault.appendingPathComponent(path), in: context) { return url }
        }
        return nil
    }

    static func candidates(_ key: String, in context: Context, attachmentFolder: String?) -> [URL] {
        if key.lowercased().hasPrefix("file:") {
            guard let url = URL(string: key), url.isFileURL else {
                let path = String(key.dropFirst(5)).replacingOccurrences(of: "^/*", with: "/", options: .regularExpression)
                return [URL(fileURLWithPath: path)]
            }
            return [url]
        }
        let vault = context.vaultRoot
        if key.hasPrefix("~") {
            return [URL(fileURLWithPath: (key as NSString).expandingTildeInPath)]
        }
        if key.hasPrefix("/") {
            // Obsidian treats a leading slash as the vault root; a real absolute
            // path is tried first and still has to pass the containment check.
            var out = [URL(fileURLWithPath: key)]
            if let vault { out.append(vault.appendingPathComponent(String(key.drop { $0 == "/" }))) }
            return out
        }
        var out = [context.folder.appendingPathComponent(key)]
        if let vault {
            out.append(vault.appendingPathComponent(key))
            if let folder = attachmentFolder, !folder.isEmpty, folder != "/" {
                if folder.hasPrefix("./") {
                    out.append(context.folder.appendingPathComponent(String(folder.dropFirst(2))).appendingPathComponent(key))
                } else {
                    out.append(vault.appendingPathComponent(folder).appendingPathComponent(key))
                }
            }
        }
        return out
    }

    /// The real path of `url` when it is a regular file of an allowed type
    /// inside the vault, the document's folder or a folder the reader allowed.
    static func admitted(_ url: URL, in context: Context) -> URL? {
        guard let real = allowedFile(url), isInsideRoots(real, in: context) else { return nil }
        return real
    }

    private static func isInsideRoots(_ real: URL, in context: Context) -> Bool {
        let pictureRoots = kind(ofExtension: real.pathExtension) == .image ? context.extraRoots : []
        let roots = [context.vaultRoot, context.folder].compactMap { $0 } + pictureRoots
        let path = real.path
        for root in roots {
            guard let base = realPath(root)?.path else { continue }
            if path.hasPrefix(base.hasSuffix("/") ? base : base + "/") { return true }
        }
        return false
    }

    /// Why a reference shows no picture: the first candidate file that exists decides. Only the reason, the path the
    /// page may print and (for a big file) its size reach the page, never the file.
    struct Refusal: Equatable {
        enum Reason: String {
            /// No candidate exists.
            case missing
            /// It exists, outside the vault, the note's folder and the folders the reader allowed.
            case outsideRoots
            /// It exists but is no regular file, or the process may not read it (permissions, a privacy block).
            case notReadable
            /// It exists with an extension the viewer does not show (`.heic`, `.tiff`).
            case notAPicture
            /// It is over `maxImageBytes`.
            case tooLarge
        }
        var reason: Reason
        /// The file as the page prints it: the absolute path when a file was found, the reference as written when not.
        var path: String
        var size: Int?

        var entry: [String: String] {
            var item = ["kind": "refused", "reason": reason.rawValue, "path": path,
                        "name": (path as NSString).lastPathComponent]
            if reason == .tooLarge, let size {
                item["size"] = MarkdownMedia.megabytes(size)
                item["limit"] = MarkdownMedia.megabytes(MarkdownMedia.maxImageBytes)
            }
            return item
        }
    }

    /// A picture the process cannot read or that is over the limit is refused when the page is built, so the page
    /// says why instead of a picture that fails to load.
    static func isServable(_ url: URL) -> Bool {
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        return size <= maxImageBytes && FileManager.default.isReadableFile(atPath: url.path)
    }

    static func megabytes(_ bytes: Int) -> String {
        let value = Double(bytes) / 1_048_576
        return value >= 10 ? "\(Int(value.rounded(.up))) MB" : String(format: "%.1f MB", value)
    }

    static func refusal(of key: String, in context: Context, index: VaultFileIndex? = nil) -> Refusal {
        var candidates = candidates(key, in: context, attachmentFolder: index?.attachmentFolder)
        if let index, let vault = context.vaultRoot, !key.hasPrefix("/"), !key.hasPrefix("~"), !key.lowercased().hasPrefix("file:") {
            candidates += index.lookup(key).map { vault.appendingPathComponent($0) }
        }
        for candidate in candidates {
            guard let real = realPath(candidate) else { continue }
            let path = candidate.standardizedFileURL.path
            let values = try? real.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            if kind(ofExtension: real.pathExtension) == nil { return Refusal(reason: .notAPicture, path: path) }
            if values?.isRegularFile != true || !FileManager.default.isReadableFile(atPath: real.path) {
                return Refusal(reason: .notReadable, path: path)
            }
            if !isInsideRoots(real, in: context) { return Refusal(reason: .outsideRoots, path: path) }
            if let size = values?.fileSize, size > maxImageBytes { return Refusal(reason: .tooLarge, path: path, size: size) }
            // Admitted and small: it resolves, so the caller never asks. Keep looking at the others.
        }
        return Refusal(reason: .missing, path: key)
    }

    /// The real path of `url` when it is a regular file of an allowed type, wherever it is.
    private static func allowedFile(_ url: URL) -> URL? {
        guard let real = realPath(url), kind(ofExtension: real.pathExtension) != nil,
              let values = try? real.resourceValues(forKeys: [.isRegularFileKey]),
              values.isRegularFile == true else { return nil }
        return real
    }

    /// realpath(3): every symlink and `..` resolved, nil when the path does not exist.
    static func realPath(_ url: URL) -> URL? {
        guard let resolved = realpath(url.path, nil) else { return nil }
        defer { free(resolved) }
        return URL(fileURLWithPath: String(cString: resolved))
    }
}

/// Vault-relative paths of every image and JSON file and of every note, for Obsidian's
/// "just the file name" references (`![[shot.png]]`, `[[Plan#Heading]]`), plus the configured
/// attachment folder. A main-queue cache, refreshed in the background at most every 30 s while used.
final class VaultFileIndex {
    let root: URL
    struct Snapshot: Sendable {
        var paths: [String]
        var attachmentFolder: String?
        /// Every `.md` file, vault-relative.
        var notes: [String] = []
    }

    private var snapshot = Snapshot(paths: [], attachmentFolder: nil)
    private var builtAt: Date?
    private var loading = false
    private var completions: [() -> Void] = []
    private let scan: @Sendable (URL) -> Snapshot
    private let caseSensitive: Bool

    private static var shared: [String: VaultFileIndex] = [:]

    static func forVault(_ root: URL) -> VaultFileIndex {
        let key = root.standardizedFileURL.path
        if let index = shared[key] { return index }
        let index = VaultFileIndex(root: root)
        shared[key] = index
        return index
    }

    init(root: URL, caseSensitive: Bool? = nil, scan: @escaping @Sendable (URL) -> Snapshot = VaultFileIndex.scan) {
        self.root = root
        self.caseSensitive = caseSensitive
            ?? (try? root.resourceValues(forKeys: [.volumeSupportsCaseSensitiveNamesKey]).volumeSupportsCaseSensitiveNames)
            ?? true
        self.scan = scan
    }

    private func sameFolder(_ left: Substring, _ right: Substring) -> Bool {
        caseSensitive ? left == right : left.lowercased() == right.lowercased()
    }

    /// A folder under this index's root, with the volume's case rules applied to the prefix.
    func relativeFolder(_ folder: URL) -> String {
        let rootParts = root.standardizedFileURL.path.split(separator: "/")
        let parts = folder.standardizedFileURL.path.split(separator: "/")
        guard parts.count >= rootParts.count,
              zip(rootParts, parts).allSatisfy({ sameFolder($0.0, $0.1) }) else { return "" }
        return parts.dropFirst(rootParts.count).joined(separator: "/")
    }

    var attachmentFolder: String? { snapshot.attachmentFolder }

    /// False until the first scan has finished: a name-only reference that misses now may still be found.
    var isReady: Bool { builtAt != nil }

    /// Whether `refreshIfNeeded` would scan again now (no scan yet, or the last one is 30 s old).
    func isStale(now: Date = Date()) -> Bool {
        guard let builtAt else { return true }
        return now.timeIntervalSince(builtAt) >= 30
    }

    /// Never reads the filesystem on the caller's queue. Concurrent requests share one scan;
    /// callbacks run on the main queue after the complete snapshot has been published.
    func refreshIfNeeded(now: Date = Date(), completion: @escaping () -> Void) {
        if !isStale(now: now) { return }
        completions.append(completion)
        guard !loading else { return }
        loading = true
        let root = root, scan = scan
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let result = scan(root)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.snapshot = result
                self.builtAt = now
                self.loading = false
                let callbacks = self.completions
                self.completions = []
                callbacks.forEach { $0() }
            }
        }
    }

    /// Vault-relative paths whose tail matches `key`, shortest first. A lookup only reads
    /// the cache; the page requests a refresh and renders again when it is ready.
    func lookup(_ key: String) -> [String] {
        let needle = key.lowercased()
        return snapshot.paths.filter { $0.lowercased() == needle || $0.lowercased().hasSuffix("/" + needle) }
            .sorted { $0.count < $1.count }
    }

    /// Vault-relative notes a link names by file name or path tail (`Plan`, `Design/Plan`, `Plan.md`), the way
    /// Obsidian resolves `[[Plan]]` written anywhere in the vault: the note that shares the most leading folders
    /// with `folder` (vault-relative, "" for the root) first, then the shortest path. Reads only the cache.
    func notes(named key: String, near folder: String) -> [String] {
        var needle = key.lowercased()
        if !needle.hasSuffix(".md") { needle += ".md" }
        let here = folder.split(separator: "/")
        func shared(_ path: String) -> Int {
            zip(path.split(separator: "/").dropLast(), here).prefix { sameFolder($0.0, $0.1) }.count
        }
        return snapshot.notes
            .filter { $0.lowercased() == needle || $0.lowercased().hasSuffix("/" + needle) }
            .map { (path: $0, shared: shared($0)) }
            .sorted { $0.shared != $1.shared ? $0.shared > $1.shared : $0.path.count < $1.path.count }
            .map(\.path)
    }

    private static func scan(_ root: URL) -> Snapshot {
        var found: [String] = []
        var notes: [String] = []
        let attachmentFolder = readAttachmentFolder(root)
        let fm = FileManager.default
        guard let en = fm.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey],
                                     options: [.skipsHiddenFiles, .skipsPackageDescendants]) else {
            return Snapshot(paths: [], attachmentFolder: attachmentFolder)
        }
        let base = root.standardizedFileURL.path
        for case let url as URL in en {
            if url.lastPathComponent == "node_modules" {
                en.skipDescendants()
                continue
            }
            let isNote = url.pathExtension.lowercased() == "md"
            guard isNote || MarkdownMedia.kind(ofExtension: url.pathExtension) != nil else { continue }
            let path = url.standardizedFileURL.path
            guard path.hasPrefix(base + "/") else { continue }
            let relative = String(path.dropFirst(base.count + 1))
            if isNote { notes.append(relative) } else { found.append(relative) }
        }
        return Snapshot(paths: found, attachmentFolder: attachmentFolder, notes: notes)
    }

    /// `.obsidian/app.json` `attachmentFolderPath`: "/" (vault root, the
    /// default), "./" (next to the note), "./x" or "x".
    static func readAttachmentFolder(_ root: URL) -> String? {
        let file = root.appendingPathComponent(".obsidian/app.json")
        guard let data = try? Data(contentsOf: file),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let folder = object["attachmentFolderPath"] as? String else { return nil }
        return folder.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// The files one page may load, by opaque token. A token stays the same for
/// the same file across renders, so typing in split view does not reload
/// every picture.
final class MarkdownMediaRegistry {
    struct Entry {
        let url: URL
        let kind: MarkdownMedia.Kind
        /// Where the file was admitted from: every read admits it again, so a file or folder swapped
        /// for a symlink after the render never reads outside the vault under an old token.
        let context: MarkdownMedia.Context

        /// The file, still inside the vault or the document's folder and still the same real path.
        var readableURL: URL? {
            guard let again = MarkdownMedia.admitted(url, in: context), again.path == url.path else { return nil }
            return again
        }
    }

    private(set) var entries: [String: Entry] = [:]
    private var tokenByPath: [String: String] = [:]
    private var generation = 0
    private let indexForVault: (URL) -> VaultFileIndex

    init(indexForVault: @escaping (URL) -> VaultFileIndex = VaultFileIndex.forVault) {
        self.indexForVault = indexForVault
    }

    /// Resolves the document's own references and returns the page's map:
    /// key → `{kind, src|token, name}`. Tokens no longer referenced are dropped.
    func update(
        markdown: String, context: MarkdownMedia.Context?, onIndexReady: (() -> Void)? = nil
    ) -> [String: [String: String]] {
        generation += 1
        let ticket = generation
        guard let context else {
            entries = [:]
            tokenByPath = [:]
            return [:]
        }
        let (references, fileNames) = MarkdownMedia.scan(markdown)
        let index = context.vaultRoot.map(indexForVault)
        // A link written as a bare note name (`[[Plan#Heading]]`) is found through the same scan: start it now, so
        // the first hover or click on it already has an answer.
        if references.isEmpty, markdown.contains("[[") || markdown.contains("](") {
            index?.refreshIfNeeded {}
        }
        if !references.isEmpty || !fileNames.isEmpty, let onIndexReady {
            index?.refreshIfNeeded { [weak self] in
                guard let self, self.generation == ticket else { return }
                onIndexReady()
            }
        }
        var next: [String: Entry] = [:]
        var nextTokens: [String: String] = [:]
        var map: [String: [String: String]] = [:]
        func register(_ url: URL, _ kind: MarkdownMedia.Kind, _ ref: MarkdownMedia.Reference) {
            let token = nextTokens[url.path] ?? tokenByPath[url.path] ?? UUID().uuidString.lowercased()
            nextTokens[url.path] = token
            next[token] = Entry(url: url, kind: kind, context: context)
            var item = ["kind": kind.rawValue, "name": url.lastPathComponent, "token": token]
            if kind == .image {
                item["src"] = "\(MarkdownMedia.scheme)://m/\(token)"
            }
            map[ref.key] = item
        }
        for ref in references where map[ref.key] == nil {
            let resolved = MarkdownMedia.resolve(ref.key, in: context, index: index).flatMap { url in
                MarkdownMedia.kind(ofExtension: url.pathExtension).map { (url: url, kind: $0) }
            }
            if let found = resolved, !(found.kind == .image && !MarkdownMedia.isServable(found.url)) {
                register(found.url, found.kind, ref)
                continue
            }
            // The vault scan is still running and will render again: a miss now is no answer yet, so the page
            // draws a quiet placeholder instead of "not found" (a pending lookup never shows its negative answer).
            if resolved == nil, let index, !index.isReady, onIndexReady != nil {
                map[ref.key] = ["kind": "pending", "name": (ref.key as NSString).lastPathComponent]
                continue
            }
            // A picture that shows nothing says why: missing, outside the folders it may come from, unreadable, a type
            // the viewer does not show, or too big. A link to a JSON file keeps being a plain link.
            if ref.embed, MarkdownMedia.kind(ofExtension: (ref.key as NSString).pathExtension) != .json {
                map[ref.key] = MarkdownMedia.refusal(of: ref.key, in: context, index: index).entry
            }
        }
        // A bare `Plan.md` links only when a click on it would open something: the same resolver as the click
        // (the note's folder, the vault root, then the vault's notes by name once the scan is ready).
        for name in fileNames {
            let key = MarkdownMedia.key(name)
            guard map[key] == nil,
                  MarkdownDocumentLinks.resolve(name, folder: context.folder, vaultRoot: context.vaultRoot?.path, index: index) != nil
            else { continue }
            map[key] = ["kind": "file", "name": name]
        }
        entries = next
        tokenByPath = nextTokens
        return map
    }

    func entry(_ token: String) -> Entry? {
        entries[token]
    }

    /// A registered JSON file's text, or nil (unknown token, other kind, too big, not UTF-8).
    func jsonText(_ token: String) -> String? {
        guard let entry = entries[token], entry.kind == .json, let url = entry.readableURL,
              let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
              size <= MarkdownMedia.maxJSONBytes,
              let data = try? Data(contentsOf: url) else { return nil }
        return String(data: data, encoding: .utf8)
    }
}

extension MarkdownMedia {
    /// Serves `gnmedia://m/<token>` for images the registry holds, and nothing else.
    final class SchemeHandler: NSObject, WKURLSchemeHandler {
        let registry: MarkdownMediaRegistry

        init(registry: MarkdownMediaRegistry) {
            self.registry = registry
        }

        func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
            guard let url = task.request.url else { return }
            guard url.host == "m", url.pathComponents.count == 2,
                  let entry = registry.entry(url.lastPathComponent), entry.kind == .image,
                  let file = entry.readableURL,
                  let mime = MarkdownMedia.imageTypes[file.pathExtension.lowercased()],
                  let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  size <= MarkdownMedia.maxImageBytes,
                  let data = try? Data(contentsOf: file) else {
                task.didFailWithError(NSError(domain: MarkdownMedia.scheme, code: 404,
                    userInfo: [NSLocalizedDescriptionKey: "not a registered image"]))
                return
            }
            var headers = ["Content-Type": mime, "Content-Length": String(data.count),
                           "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"]
            if mime == "image/svg+xml" {
                headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:"
            }
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)
                ?? URLResponse(url: url, mimeType: mime, expectedContentLength: data.count, textEncodingName: nil)
            task.didReceive(response)
            task.didReceive(data)
            task.didFinish()
        }

        func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
    }
}
