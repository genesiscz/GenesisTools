// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravelTests/Ask/ChatAttachTests.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  AttachReaderTests.swift
//
//  What is read of each kind of file and what is refused. The part of the app's tests that needs no chat.
//

import AppKit
import CoreText
import GenesisKitAIBorder
import XCTest
@testable import GenesisKitAIAssistantComponents

@MainActor
final class AttachReaderTests: XCTestCase {
    private var folder: URL!

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("attach-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        _ = NSApplication.shared
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: folder)
    }

    private func file(_ name: String, _ data: Data) throws -> URL {
        let url = folder.appendingPathComponent(name)
        try data.write(to: url)
        return url
    }

    private func file(_ name: String, _ text: String) throws -> URL { try file(name, Data(text.utf8)) }

    private func read(_ url: URL, picture: String = "Invoice of Lanterna") async throws -> AttachedFile {
        try await AttachReader.read(url) { _ in picture }
    }

    private func refusal(_ url: URL, picture: String = "x") async -> String {
        do {
            _ = try await read(url, picture: picture)
            return "read"
        } catch {
            return (error as? AttachRefusal)?.words ?? "\(error)"
        }
    }

    func testTextKindsAreReadAsTheyAre() async throws {
        for name in ["a.txt", "a.md", "a.log", "a.csv", "a.json", "a.swift", "a.py", "notes"] {
            let found = try await read(file(name, "alice, 4200\n"))
            XCTAssertEqual(found, AttachedFile(name: name, text: "alice, 4200", url: folder.appendingPathComponent(name)), name)
        }
    }

    func testAnOlderCzechTableIsReadToo() async throws {
        let data = try XCTUnwrap("jméno;částka\nŽofie;12".data(using: .windowsCP1250))
        let found = try await read(file("a.csv", data))
        XCTAssertEqual(found.text, "jméno;částka\nŽofie;12")
    }

    func testALongFileIsCutAndSaysSo() async throws {
        let found = try await read(file("long.txt", String(repeating: "ž", count: AttachReader.limit + 5)))
        XCTAssertEqual(found.text.count, AttachReader.limit)
        XCTAssertTrue(found.isCut)
    }

    func testAFileOfFiftyMegabytesIsReadOnlyAtItsStart() async throws {
        let url = try file("big.log", Data(repeating: UInt8(ascii: "a"), count: 50 * 1_024 * 1_024))
        let found = try await read(url)
        XCTAssertEqual(found.text.count, AttachReader.limit)
        XCTAssertTrue(found.isCut)
    }

    func testPicturesAreReadByTheReaderAndPDFsByTheirText() async throws {
        let bitmap = try XCTUnwrap(NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: 20, pixelsHigh: 10, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
            isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        let picture = try await read(file("shot.png", png))
        XCTAssertEqual(picture.text, "Invoice of Lanterna")
        let paper = try await read(file("paper.pdf", pdf("Offer for Meadow")))
        XCTAssertTrue(paper.text.contains("Offer for Meadow"), paper.text)
    }

    func testWhatHoldsNoTextIsRefused() async throws {
        let png = try XCTUnwrap(NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: 4, pixelsHigh: 4, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
            isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)?
            .representation(using: .png, properties: [:]))
        let cases: [(URL, String)] = [
            (try file("empty.txt", ""), "“empty.txt” is empty."),
            (try file("blank.txt", " \n\n "), "No text was found in “blank.txt”."),
            (try file("blank.pdf", pdf("")), "No text was found in “blank.pdf”."),
            (try file("broken.pdf", "not a PDF"), "“broken.pdf” could not be read."),
            (try file("app.bin", Data([0, 1, 2, 3])), "“app.bin” holds no text that can be read."),
            (folder, "“\(folder.lastPathComponent)” is a folder. Add the files in it."),
            (folder.appendingPathComponent("gone.txt"), "“gone.txt” could not be read."),
        ]
        for (url, words) in cases {
            let said = await refusal(url)
            XCTAssertEqual(said, words)
        }
        let empty = await refusal(try file("pixel.png", png), picture: "")
        XCTAssertEqual(empty, "No text was found in “pixel.png”.")
    }

    func testALinkToAFileIsFollowedAndALinkToAFolderIsNot() async throws {
        let target = try file("real.txt", "Orchard")
        let link = folder.appendingPathComponent("link.txt")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: target)
        let found = try await read(link)
        XCTAssertEqual(found, AttachedFile(name: "link.txt", text: "Orchard", url: link))
        let other = folder.appendingPathComponent("dir")
        try FileManager.default.createSymbolicLink(at: other, withDestinationURL: folder)
        let said = await refusal(other)
        XCTAssertTrue(said.contains("is a folder"), said)
    }

    func testAnAppCanSetTheNumberOfCharactersThatGoAlong() async throws {
        let found = try await AttachReader.read(file("a.txt", "Orchard pruning"), limit: 7) { _ in "" }
        XCTAssertEqual(found.text, "Orchard")
        XCTAssertTrue(found.isCut)
    }

    func testACopiedPictureIsReadAndRefusedInWords() async throws {
        let context = try XCTUnwrap(CGContext(data: nil, width: 4, height: 4, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpaceCreateDeviceRGB(),
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let image = try XCTUnwrap(context.makeImage())
        let found = try await AttachReader.read(image) { _ in " Offer for Meadow " }
        XCTAssertEqual(found, AttachedFile(name: "Copied picture", text: "Offer for Meadow"))
        do {
            _ = try await AttachReader.read(image) { _ in "" }
            XCTFail("an empty picture was taken")
        } catch {
            XCTAssertEqual((error as? AttachRefusal)?.words, "No text was found in “Copied picture”.")
        }
    }

    private func pdf(_ text: String) -> Data {
        let data = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 300, height: 200)
        guard let consumer = CGDataConsumer(data: data), let context = CGContext(consumer: consumer, mediaBox: &box, nil)
        else { return Data() }
        context.beginPDFPage(nil)
        if !text.isEmpty {
            let line = CTLineCreateWithAttributedString(NSAttributedString(
                string: text, attributes: [.font: NSFont.systemFont(ofSize: 14)]))
            context.textPosition = CGPoint(x: 20, y: 100)
            CTLineDraw(line, context)
        }
        context.endPDFPage()
        context.closePDF()
        return data as Data
    }
}