// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Attach/AttachReader.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  AttachReader.swift
//
//  The text of a file that a person gives to the chat. The file itself is read once and kept nowhere.
//

import CoreGraphics
import Foundation
import GenesisKitAIBorder
import ImageIO
import PDFKit
import UniformTypeIdentifiers

/// Why a file gives no text, in words for the person.
nonisolated public struct AttachRefusal: Error, Equatable, Sendable {
    public var words: String

    public init(_ words: String) { self.words = words }
}

nonisolated public enum AttachReader {
    /// How many files an app lets go with one question.
    public static let most = 5
    /// How many characters of one file go along.
    public static let limit = 20_000
    /// Reads the text of a picture. The app gives it: the kit reads none by itself.
    public typealias Recognition = @Sendable (CGImage) async throws -> String

    public static func read(_ url: URL, limit: Int = AttachReader.limit, picture: Recognition) async throws -> AttachedFile {
        let name = url.lastPathComponent.precomposedStringWithCanonicalMapping
        let file = url.resolvingSymlinksInPath()
        guard let values = try? file.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .fileSizeKey,
                                                              .contentTypeKey]) else {
            throw AttachRefusal(String(localized: "“\(name)” could not be read."))
        }
        if values.isDirectory == true {
            throw AttachRefusal(String(localized: "“\(name)” is a folder. Add the files in it."))
        }
        guard values.isRegularFile == true else {
            throw AttachRefusal(String(localized: "“\(name)” could not be read."))
        }
        guard values.fileSize != 0 else { throw AttachRefusal(String(localized: "“\(name)” is empty.")) }
        let type = values.contentType ?? UTType(filenameExtension: file.pathExtension)
        let found: (text: String, isCut: Bool)
        if type?.conforms(to: .pdf) == true {
            found = try pdf(file, name, limit: limit)
        } else if type?.conforms(to: .image) == true {
            found = (try await recognized(file, name, picture), false)
        } else {
            found = try plain(file, name, size: values.fileSize ?? 0, limit: limit)
        }
        let text = found.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw AttachRefusal(String(localized: "No text was found in “\(name)”.")) }
        return AttachedFile(name: name, text: String(text.prefix(limit)), isCut: found.isCut || text.count > limit, url: url)
    }

    /// A picture from the clipboard, which has no name of its own.
    public static func read(_ image: CGImage, limit: Int = AttachReader.limit, picture: Recognition) async throws -> AttachedFile {
        let name = String(localized: "Copied picture")
        guard let found = try? await picture(image) else {
            throw AttachRefusal(String(localized: "“\(name)” could not be read."))
        }
        let text = found.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw AttachRefusal(String(localized: "No text was found in “\(name)”.")) }
        return AttachedFile(name: name, text: String(text.prefix(limit)), isCut: text.count > limit)
    }

    private static func pdf(_ file: URL, _ name: String, limit: Int) throws -> (String, Bool) {
        guard let document = PDFDocument(url: file) else {
            throw AttachRefusal(String(localized: "“\(name)” could not be read."))
        }
        if document.isLocked { throw AttachRefusal(String(localized: "“\(name)” is locked with a password.")) }
        var text = ""
        var read = 0
        while read < document.pageCount, text.count <= limit {
            text += (document.page(at: read)?.string ?? "") + "\n"
            read += 1
        }
        return (text, read < document.pageCount)
    }

    /// A large picture is made smaller first, so that it does not fill the memory.
    private static func recognized(_ file: URL, _ name: String, _ picture: Recognition) async throws -> String {
        let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                       kCGImageSourceCreateThumbnailWithTransform: true,
                       kCGImageSourceThumbnailMaxPixelSize: 4_096] as CFDictionary
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options),
              let text = try? await picture(image) else {
            throw AttachRefusal(String(localized: "“\(name)” could not be read."))
        }
        return text
    }

    /// Only the start of a file is read: a character takes at most four bytes.
    private static func plain(_ file: URL, _ name: String, size: Int, limit: Int) throws -> (String, Bool) {
        let most = limit * 4 + 4
        guard let handle = try? FileHandle(forReadingFrom: file) else {
            throw AttachRefusal(String(localized: "“\(name)” could not be read."))
        }
        defer { try? handle.close() }
        guard var data = try? handle.read(upToCount: most), let text = decoded(&data) else {
            throw AttachRefusal(String(localized: "“\(name)” holds no text that can be read."))
        }
        return (text, size > data.count)
    }

    /// UTF-8, UTF-16 with its mark, and the older Czech table that a spreadsheet still writes. Nil for bytes that are
    /// no text.
    private static func decoded(_ data: inout Data) -> String? {
        if data.starts(with: [0xFF, 0xFE]) || data.starts(with: [0xFE, 0xFF]) {
            return String(data: data, encoding: .utf16)
        }
        guard !data.contains(0) else { return nil }
        // The read can end inside a character.
        for dropped in 0..<4 {
            if let text = String(data: data.dropLast(dropped), encoding: .utf8) { return text }
        }
        return String(data: data, encoding: .windowsCP1250)
    }
}
