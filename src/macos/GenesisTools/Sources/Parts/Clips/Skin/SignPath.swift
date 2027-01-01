import SwiftUI

extension Path {
    /// The path of a drawing as the design's SVG files write it: M L H V Q C and Z, large letters for a place and small ones
    /// for a way. The signs come from there word by word, so a new sign is a copied line.
    init(sign text: String) {
        self.init()
        var letter: Character = "M"
        var numbers: [CGFloat] = []
        var here = CGPoint.zero
        var start = CGPoint.zero
        var word = ""

        func flushWord() {
            if let number = Double(word) { numbers.append(CGFloat(number)) }
            word = ""
        }

        func take(_ count: Int, _ path: inout Path) {
            while numbers.count >= count, count > 0 {
                let own = Array(numbers.prefix(count))
                numbers.removeFirst(count)
                let from = letter.isLowercase ? here : .zero
                let point = { (index: Int) in CGPoint(x: from.x + own[index], y: from.y + own[index + 1]) }
                switch letter.uppercased() {
                case "M":
                    here = point(0)
                    start = here
                    path.move(to: here)
                    letter = letter.isLowercase ? "l" : "L"
                case "L":
                    here = point(0)
                    path.addLine(to: here)
                case "H":
                    here.x = from.x + own[0]
                    path.addLine(to: here)
                case "V":
                    here.y = from.y + own[0]
                    path.addLine(to: here)
                case "Q":
                    path.addQuadCurve(to: point(2), control: point(0))
                    here = point(2)
                default:
                    path.addCurve(to: point(4), control1: point(0), control2: point(2))
                    here = point(4)
                }
            }
        }

        let counts: [String: Int] = ["M": 2, "L": 2, "H": 1, "V": 1, "Q": 4, "C": 6]
        for character in text {
            if character.isLetter {
                flushWord()
                take(counts[letter.uppercased()] ?? 0, &self)
                letter = character
                if character == "Z" || character == "z" {
                    closeSubpath()
                    here = start
                }
            } else if character == "," || character == " " || character == "-" {
                flushWord()
                if character == "-" { word = "-" }
            } else {
                word.append(character)
            }
        }
        flushWord()
        take(counts[letter.uppercased()] ?? 0, &self)
    }

    static func disc(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat, _ other: CGFloat? = nil) -> Path {
        let height = other ?? radius
        return Path(ellipseIn: CGRect(x: x - radius, y: y - height, width: radius * 2, height: height * 2))
    }

    /// A star or a rosette around the middle of a 100 wide sign.
    static func around(_ steps: Int, radius: (Int) -> Double) -> Path {
        Path { path in
            for step in 0..<steps {
                let angle = Double(step) * 2 * .pi / Double(steps), r = radius(step)
                let point = CGPoint(x: 50 + cos(angle) * r, y: 50 + sin(angle) * r)
                if step == 0 { path.move(to: point) } else { path.addLine(to: point) }
            }
            path.closeSubpath()
        }
    }
}
