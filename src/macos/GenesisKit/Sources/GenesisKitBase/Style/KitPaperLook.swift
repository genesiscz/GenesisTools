import SwiftUI

/// Controls on a field of one strong colour (yellow, violet, pink): black words, white keys that stand on a foot, and the
/// chosen segment is black. The field is as light on a dark Mac as on a light one, so no answer asks for the scheme.
enum KitPaperLook {
    static let ink = Color(red: 0.067, green: 0.067, blue: 0.067)
    private static let foot = KitShadow(.black.opacity(0.35), radius: 0, y: 2.5)

    static func surface(_ ask: KitSurfaceAsk) -> KitSurface {
        switch ask.role {
        case .well: return KitSurface(fill: Color.black.opacity(0.16), label: ink)
        case .thumb: return KitSurface(fill: ink, label: .white)
        case .segment: return KitSurface(fill: Color.black.opacity(ask.by(0, 0.07, 0.14)), label: ink)
        case .primary: return KitSurface(fill: ask.tint ?? ink, shadow: KitShadow(.black, radius: 0, y: 2.5), label: ask.tint.map(KitSurface.letters(on:)) ?? .white, brightness: ask.by(0, 0.12, 0.2))
        // A control of this role draws its stroke and no fill, so the stroke is what makes it a key.
        case .ghost: return KitSurface(fill: Color.white, stroke: KitSurface.line(ink.opacity(0.45)), label: ink)
        case .tinted, .soft: return KitSurface(fill: Color(white: ask.by(1, 0.95, 0.88)), shadow: foot, label: ask.tint ?? ink)
        case .plain: return KitSurface(fill: Color.black.opacity(ask.by(0, 0.08, 0.15)), label: ask.tint ?? ink)
        case .badge: return KitSurface(fill: ask.selected ? Color.white.opacity(0.24) : Color.black.opacity(0.14), label: ask.selected ? .white : ink)
        case .wash: return KitSurface(fill: (ask.tint ?? .black).opacity(ask.by(0, 0.1, 0.18)), label: ink)
        }
    }
}
