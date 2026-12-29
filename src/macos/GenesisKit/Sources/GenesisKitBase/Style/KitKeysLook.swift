import SwiftUI

/// Keys that stand on a foot on the window's own ground, dark or light: the look of the editors that are made of tools. The
/// chosen segment is white in a dark window and black in a light one.
enum KitKeysLook {
    private static func grey(_ hex: UInt32) -> Color {
        Color(.sRGB, red: Double(hex >> 16 & 0xFF) / 255, green: Double(hex >> 8 & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
    }

    static func surface(_ ask: KitSurfaceAsk) -> KitSurface {
        let ink = grey(ask.dark ? 0xF5F5F7 : 0x1D1D1F), main = grey(ask.dark ? 0xFFFFFF : 0x1B1B1E), onMain = grey(ask.dark ? 0x111111 : 0xFFFFFF)
        let key = grey(ask.dark ? 0x34343B : 0xFFFFFF), foot = KitShadow(grey(ask.dark ? 0x0C0C0E : 0xCBC9C2), radius: 0, y: 2)
        switch ask.role {
        case .well: return KitSurface(fill: ink.opacity(ask.dark ? 0.065 : 0.055), label: ink)
        case .thumb: return KitSurface(fill: main, label: onMain)
        case .segment: return KitSurface(fill: ink.opacity(ask.by(0, 0.06, 0.12)), label: ink.opacity(0.7))
        case .primary: return KitSurface(fill: ask.tint ?? main, shadow: KitShadow(grey(ask.dark ? 0xB9BCC6 : 0x000000), radius: 0, y: 2), label: ask.tint.map(KitSurface.letters(on:)) ?? onMain, brightness: ask.by(0, -0.04, -0.1))
        // A control of this role draws its stroke and no fill, so the stroke is what makes it a key.
        case .ghost: return KitSurface(fill: ink.opacity(ask.by(0.075, 0.12, 0.18)), stroke: KitSurface.line(ink.opacity(0.16)), label: ask.tint ?? ink)
        case .tinted, .soft: return KitSurface(fill: key, shadow: foot, label: ask.tint ?? ink, brightness: ask.by(0, ask.dark ? 0.06 : -0.03, ask.dark ? 0.1 : -0.07))
        case .plain: return KitSurface(fill: ink.opacity(ask.by(0, 0.08, 0.15)), label: ask.tint ?? ink)
        case .badge: return KitSurface(fill: ask.selected ? onMain.opacity(0.16) : ink.opacity(0.14), label: ask.selected ? onMain : ink)
        case .wash: return KitSurface(fill: (ask.tint ?? ink).opacity(ask.by(0, 0.09, 0.16)), label: ink)
        }
    }
}
