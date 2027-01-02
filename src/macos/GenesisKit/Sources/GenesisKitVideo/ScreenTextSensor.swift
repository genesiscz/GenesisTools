import Foundation
import Vision

/// The text in the picture, each line once, with the time it stood there: again only after it was gone for a while.
struct ScreenTextSensor {
    struct Found {
        var text: String
        var box: CGRect
        var atSec = 0.0
        /// When it was read for the last time, and how often it was read.
        var toSec = 0.0
        var readings = 1
    }

    private static let goneAfterSec = 3.0
    let languages: [String]
    private(set) var lines: [Found] = []

    init(languages: [String]) { self.languages = languages }

    mutating func read(_ frame: SampledFrame) throws {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = languages
        request.usesLanguageCorrection = false
        request.minimumTextHeight = 0.018
        try VNImageRequestHandler(cvPixelBuffer: frame.pixels).perform([request])
        let lines = (request.results ?? []).compactMap { observation -> Found? in
            guard let best = observation.topCandidates(1).first, best.confidence >= 0.4, best.string.count > 1 else { return nil }
            return Found(text: best.string, box: observation.boundingBox.fromTop)
        }
        add(lines, atSec: frame.atSec)
    }

    /// One line read twice is rarely the same to the letter ("BRASKOVICI", "BRÁŠKOVICI"): a fifth of it may differ.
    static func reads(_ a: String, as b: String) -> Bool {
        let fold = { (text: String) in
            Array(text.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: nil).unicodeScalars.filter(CharacterSet.alphanumerics.contains))
        }
        let (one, two) = (fold(a), fold(b))
        guard !one.isEmpty, !two.isEmpty else { return a == b }
        // Another number is another line: a counter that goes from 315 to 320 differs in less than a fifth.
        let digits = { (letters: [Unicode.Scalar]) in letters.filter(CharacterSet.decimalDigits.contains) }
        guard digits(one).count != digits(two).count || digits(one) == digits(two) else { return false }
        var row = Array(0...two.count)
        for (i, letter) in one.enumerated() {
            var diagonal = row[0]
            row[0] = i + 1
            for j in two.indices {
                let changed = diagonal + (letter == two[j] ? 0 : 1)
                diagonal = row[j + 1]
                row[j + 1] = min(changed, diagonal + 1, row[j] + 1)
            }
        }
        return row[two.count] * 5 <= max(one.count, two.count)
    }

    /// Answers how many of the lines are new at `atSec`.
    @discardableResult
    mutating func add(_ found: [Found], atSec: Double) -> Int {
        var new = 0
        for line in found {
            let known = lines.lastIndex {
                atSec - $0.toSec <= Self.goneAfterSec && $0.box.overlap(line.box) > 0.5 && Self.reads($0.text, as: line.text)
            }
            if let known {
                lines[known].toSec = atSec
                lines[known].readings += 1
            } else {
                lines.append(Found(text: line.text, box: line.box, atSec: atSec, toSec: atSec))
                new += 1
            }
        }
        return new
    }
}
