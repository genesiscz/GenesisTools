import AppKit
import SwiftUI

/// A colour of a skin with its value on a dark and on a light window. Two of them mix in OKLab, as the design was drawn,
/// so a field that is a quarter yellow looks a quarter yellow and not brown.
struct SkinColor: Hashable, Sendable {
    struct Value: Hashable, Sendable {
        var red: Double
        var green: Double
        var blue: Double
        var alpha = 1.0

        init(red: Double, green: Double, blue: Double, alpha: Double = 1) {
            self.red = red
            self.green = green
            self.blue = blue
            self.alpha = alpha
        }

        /// 0xFFC93C, as the design writes it.
        init(_ hex: UInt32, _ alpha: Double = 1) {
            self.init(red: Double(hex >> 16 & 0xFF) / 255, green: Double(hex >> 8 & 0xFF) / 255, blue: Double(hex & 0xFF) / 255, alpha: alpha)
        }

        var nsColor: NSColor { NSColor(srgbRed: red, green: green, blue: blue, alpha: alpha) }

        /// `share` of this colour, the rest of the other one.
        func mixed(_ share: Double, with other: Value) -> Value {
            let (a, b) = (lab, other.lab)
            let part = { (index: Int) in a[index] * share + b[index] * (1 - share) }
            return Value(lab: [part(0), part(1), part(2)], alpha: alpha * share + other.alpha * (1 - share))
        }

        private var lab: [Double] {
            let line = { (v: Double) in v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
            let (r, g, b) = (line(red), line(green), line(blue))
            let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
            let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
            let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
            return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
                    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s]
        }

        private init(lab: [Double], alpha: Double) {
            let l = pow(lab[0] + 0.3963377774 * lab[1] + 0.2158037573 * lab[2], 3)
            let m = pow(lab[0] - 0.1055613458 * lab[1] - 0.0638541728 * lab[2], 3)
            let s = pow(lab[0] - 0.0894841775 * lab[1] - 1.2914855480 * lab[2], 3)
            let curve = { (v: Double) in min(1, max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1 / 2.4) - 0.055)) }
            self.init(red: curve(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
                      green: curve(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
                      blue: curve(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s), alpha: alpha)
        }

        /// WCAG's relative luminance, for the contrast tests.
        var luminance: Double {
            let line = { (v: Double) in v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
            return 0.2126 * line(red) + 0.7152 * line(green) + 0.0722 * line(blue)
        }

        /// This colour as it shows on an opaque one.
        func over(_ ground: Value) -> Value {
            Value(red: red * alpha + ground.red * (1 - alpha), green: green * alpha + ground.green * (1 - alpha), blue: blue * alpha + ground.blue * (1 - alpha))
        }

        /// How far two colours are from each other, 0 for the same one and 1.7 from black to white.
        func distance(to other: Value) -> Double {
            (pow(red - other.red, 2) + pow(green - other.green, 2) + pow(blue - other.blue, 2)).squareRoot()
        }

        func contrast(on ground: Value) -> Double {
            let (a, b) = (over(ground).luminance, ground.luminance)
            return (max(a, b) + 0.05) / (min(a, b) + 0.05)
        }
    }

    var dark: Value
    var light: Value

    init(dark: Value, light: Value) {
        self.dark = dark
        self.light = light
    }

    init(_ dark: UInt32, _ light: UInt32) { self.init(dark: Value(dark), light: Value(light)) }
    init(_ both: UInt32) { self.init(both, both) }

    func mixed(_ share: Double, with other: SkinColor) -> SkinColor {
        SkinColor(dark: dark.mixed(share, with: other.dark), light: light.mixed(share, with: other.light))
    }

    /// Another share on a light window than on a dark one.
    func mixed(dark: Double, light: Double, with other: SkinColor) -> SkinColor {
        SkinColor(dark: self.dark.mixed(dark, with: other.dark), light: self.light.mixed(light, with: other.light))
    }

    /// Follows the window's face. Make it once and keep it: two of them never compare equal, so a new one draws again.
    var color: Color { Color(nsColor: nsColor) }

    var nsColor: NSColor {
        let (dark, light) = (dark.nsColor, light.nsColor)
        return NSColor(name: nil) { $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light }
    }
}
