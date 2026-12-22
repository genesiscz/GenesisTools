import ApplicationServices
import CoreGraphics
import Foundation

/// One read path for an observed AX tree. The builder below applies every rule the snapshot
/// contract depends on; a source only answers what the AX server said, so two sources that
/// answer the same questions produce byte-identical rows.
public protocol HierarchySource {
    /// nil when the attribute is unsupported, has no value, or failed to read.
    func attribute(_ element: AXUIElement, _ name: String) -> Any?
    /// [] when the element has no children; throws when the read itself failed.
    func children(of element: AXUIElement) throws -> [AXUIElement]
    func actionNames(of element: AXUIElement) -> [String]
    /// nil when settability could not be determined.
    func isValueSettable(_ element: AXUIElement) -> Bool?
    /// Why `children(of:)` gives only a part of the children, or nil when it gives all of them.
    func omitted(_ element: AXUIElement) -> String?
}

extension HierarchySource {
    public func omitted(_ element: AXUIElement) -> String? { nil }
}

public struct ObservedTreeError: Error, LocalizedError {
    public let message: String
    /// An element went away during the walk (kAXErrorInvalidUIElement): a live window re-rendered.
    /// A moment, not an empty subtree, so a reader may read the whole tree again.
    public let vanished: Bool
    /// The app has the window, and the screen does not show it: it just opens, just closed, or is on another space.
    public let offscreen: Bool
    public init(_ message: String, vanished: Bool = false, offscreen: Bool = false) {
        self.message = message
        self.vanished = vanished
        self.offscreen = offscreen
    }
    public var errorDescription: String? { message }

    /// True for the moment a live window re-rendered under the walk.
    public static func isVanished(_ error: Error) -> Bool {
        (error as? ObservedTreeError)?.vanished == true
    }
}

/// Thrown by `children(of:)` for an element below the root that went away during the walk (a
/// streaming transcript row, a ticking label). The builder leaves out its row and its subtree and
/// counts it in `ObservedTreeData.vanished`; the root going away is still an `ObservedTreeError`.
public struct VanishedElement: Error {
    public init() {}
}

/// The element still exists, but its children could not be read. This is never an empty subtree.
public struct UnreadableChildren: Error, LocalizedError {
    public let code: Int32
    public init(_ code: Int32) { self.code = code }
    public var errorDescription: String? { "AX children read failed (\(code)); subtree was not observed" }
}

public struct ObservedTreeData {
    public var elements: [AXUIElement] = []
    public var frames: [CGRect] = []
    public var rows: [[String: Any]] = []
    public var digest: String = ""
    /// Elements that vanished during this walk, left out with their subtrees.
    public var vanished = 0
    /// Rows at the depth limit whose children `--truncate` left out.
    public var truncatedAt: [Int] = []
    public var unreadableSubtrees: Int { rows.filter { $0["childrenUnreadable"] is String }.count }
    public init() {}
}

/// Attributes copied verbatim into every row, in this order.
public let observedAttributeKeys = [
    "AXIdentifier", "AXTitle", "AXDescription", "AXSubrole", "AXRoleDescription", "AXValue", "AXURL",
    "AXEnabled", "AXFocused", "AXSelected", "AXExpanded", "AXSelectedText", "AXSelectedTextRange", "AXModal",
]
public let observedElementLimit = 4000
/// The deepest `--depth` see accepts.
public let maxObservedDepth = 50

/// A refused depth names the maximum, a retry that can work, and --truncate for a partial tree.
func depthOverflowMessage(_ depth: Int) -> String {
    if depth >= maxObservedDepth {
        return "AX tree exceeds --depth \(depth), the maximum: this window's tree is deeper than see can observe; add --truncate to get it cut at depth \(depth) with truncated: true"
    }
    return "AX tree exceeds --depth \(depth) (max \(maxObservedDepth)); retry with --depth auto (\(maxObservedDepth)), or add --truncate to get the tree cut at depth \(depth) with truncated: true"
}

/// AppKit animates anonymous glyph groups inside standard window buttons. Expose the actual
/// button as a leaf; those decorative descendants are not controls.
private let windowButtonSubroles: Set<String> = ["AXCloseButton", "AXZoomButton", "AXFullScreenButton", "AXMinimizeButton"]

/// Clamped rounding for AX geometry: detached or not-yet-laid-out elements report non-finite or
/// absurd coordinates, and a whole-tree walk hits one eventually.
public func snapshotPx(_ value: CGFloat) -> Int {
    guard value.isFinite else { return 0 }
    return Int(min(max(value.rounded(), -1_000_000), 1_000_000))
}

public func snapshotFrame(_ element: AXUIElement, source: HierarchySource) -> CGRect {
    var position = CGPoint.zero
    var size = CGSize.zero
    if let raw = source.attribute(element, kAXPositionAttribute as String) {
        let object = raw as AnyObject
        if CFGetTypeID(object) == AXValueGetTypeID() {
            AXValueGetValue(object as! AXValue, .cgPoint, &position)
        }
    }
    if let raw = source.attribute(element, kAXSizeAttribute as String) {
        let object = raw as AnyObject
        if CFGetTypeID(object) == AXValueGetTypeID() {
            AXValueGetValue(object as! AXValue, .cgSize, &size)
        }
    }
    return CGRect(origin: position, size: size)
}

/// The message of a walk stopped by the caller's deadline. It names how far the walk got, because
/// "timed out" alone reads the same as a hung app.
public func observationBudgetMessage(walked: Int) -> String {
    "observation budget ran out after \(walked) elements; the rest of the window was not walked, so this is no evidence about it"
}

/// Pre-order walk from `root`. Shared AX objects are visited once, window buttons are leaves,
/// chrome scope omits web-area descendants, and a tree deeper than `depth` or larger than
/// `observedElementLimit` is refused rather than truncated. `expired` is the caller's deadline:
/// once it answers true the walk stops with an error. A non-root child-list failure retains its
/// row with childrenUnreadable, so callers can distinguish an unknown subtree from an empty one.
public func buildObservedTree(root: AXUIElement, source: HierarchySource, depth: Int, scope: String,
                              truncate: Bool = false, expired: () -> Bool = { false }) throws -> ObservedTreeData {
    guard (1...maxObservedDepth).contains(depth) else {
        throw ObservedTreeError("--depth must be between 1 and \(maxObservedDepth)")
    }
    var tree = ObservedTreeData()
    var visited = SnapshotObjectSet()
    var ancestry: [(depth:Int,row:[String:Any])] = []
    func walk(_ element: AXUIElement, level: Int, clip: CGRect) throws {
        let identity = CFHash(element)
        guard visited.insert(element) else {
            return
        }
        guard tree.elements.count < observedElementLimit else {
            throw ObservedTreeError("AX tree exceeds \(observedElementLimit) elements; snapshot refused rather than truncated")
        }
        guard !expired() else {
            throw ObservedTreeError(observationBudgetMessage(walked: tree.elements.count))
        }
        let rawChildren: [AXUIElement]
        var childrenUnreadable: String?
        do {
            rawChildren = try source.children(of: element)
        } catch is VanishedElement {
            // Gone from the UI: no row for it, so no index can point at a dead element.
            tree.vanished += 1
            return
        } catch let error as UnreadableChildren {
            guard level > 0 else { throw error }
            rawChildren = []
            childrenUnreadable = error.localizedDescription
        }
        let subrole = source.attribute(element, "AXSubrole") as? String ?? ""
        let windowButton = windowButtonSubroles.contains(subrole)
        let role = source.attribute(element, "AXRole") as? String ?? ""
        let omittedWebContent = scope == "chrome" && role == "AXWebArea"
        let children = windowButton || omittedWebContent ? [] : rawChildren
        // A row at the depth limit that still has children: refused by default, or kept as a leaf
        // under --truncate. Its index stays where a full walk would put it, so act can address it.
        let cut = level >= depth && !children.isEmpty
        guard !cut || truncate else {
            throw ObservedTreeError(depthOverflowMessage(depth))
        }
        let frame = snapshotFrame(element, source: source)
        // A popover is an owned floating window, even when AX nests it below a scroll area.
        let visibleClip = role == "AXPopover" ? frame : clip
        var row: [String: Any] = [
            "index": tree.elements.count, "depth": level, "role": role,
            "identity": identity,
            "x": snapshotPx(frame.minX), "y": snapshotPx(frame.minY),
            "width": snapshotPx(frame.width), "height": snapshotPx(frame.height),
            "visible": frame.width > 0 && frame.height > 0 && visibleClip.contains(CGPoint(x: frame.midX, y: frame.midY)),
            "actions": source.actionNames(of: element).sorted(),
        ]
        if let childrenUnreadable { row["childrenUnreadable"] = childrenUnreadable }
        // A long line or a wide text node can have its CENTER clipped by a narrow column while most of
        // it is on screen. Record where the visible part is, so a click can land there instead of being
        // refused ("element center is outside its window/scroll clip").
        let shown = frame.intersection(visibleClip)
        if row["visible"] as? Bool != true, !shown.isNull, shown.width >= 4, shown.height >= 4 {
            row["visibleX"] = snapshotPx(shown.midX)
            row["visibleY"] = snapshotPx(shown.midY)
        }
        if omittedWebContent {
            row["childrenOmitted"] = "chrome scope"
        } else if let omitted = source.omitted(element) {
            row["childrenOmitted"] = omitted
        }
        var hasValue = false
        for key in observedAttributeKeys {
            guard let value = source.attribute(element, key) else {
                continue
            }
            if key == "AXValue" {
                hasValue = true
            }
            let object = value as AnyObject
            if key == "AXSelectedTextRange", CFGetTypeID(object) == AXValueGetTypeID() {
                var range = CFRange(location: 0, length: 0)
                guard AXValueGetValue(object as! AXValue, .cfRange, &range) else {
                    throw ObservedTreeError("selected text range is unreadable; inspect again")
                }
                row[key] = "\(range.location):\(range.length)"
            } else if let stable = snapshotValue(value) {
                row[key] = stable
            } else {
                row["\(key)Readable"] = false
            }
        }
        // Settability is one more round trip per element, and it only means anything where an
        // AXValue exists to set.
        if hasValue, let settable = source.isValueSettable(element) {
            row["valueSettable"] = settable
        }
        if ["AXTextField", "AXTextArea", "AXComboBox", "AXPopUpButton"].contains(role),
           let invalid = source.attribute(element, "AXInvalid"), let value = snapshotValue(invalid) {
            row["AXInvalid"] = value
        }
        while let last = ancestry.last, last.depth >= level { ancestry.removeLast() }
        row["targetKey"] = try snapshotTargetKey(row,ancestors:ancestry.map { $0.row })
        // The identity that survives a live window. An AXIdentifier is preferred outright, because
        // it is the only attribute that neither a clock beside the element nor the element's own
        // changing label can move. Without one, fall back to the identity before sibling text is
        // folded in, which is still better than the whole-tree digest.
        row["stableKey"] = try snapshotStableKey(row, ancestors: ancestry.map { $0.row }) ?? row["targetKey"]
        ancestry.append((level,row))
        tree.elements.append(element)
        tree.frames.append(frame)
        tree.rows.append(row)
        if cut {
            tree.truncatedAt.append(tree.rows.count - 1)
            return
        }
        let childClip = role == "AXScrollArea" ? visibleClip.intersection(frame) : visibleClip
        for child in children {
            try walk(child, level: level + 1, clip: childClip)
        }
    }
    try walk(root, level: 0, clip: snapshotFrame(root, source: source))
    guard !expired() else {
        throw ObservedTreeError(observationBudgetMessage(walked: tree.elements.count))
    }
    // Before the binders rewrite targetKey: the fallback must be the identity as it was when the
    // stable key was chosen, not one that has had sibling text folded into it.
    demoteSharedStableKeys(&tree.rows)
    do {
        try bindTargetsToSiblingText(&tree.rows)
        try bindTargetsToBrowserDocument(&tree.rows)
        promoteSharedStableKeys(&tree.rows)
        tree.digest = try snapshotDigest(tree.rows)
    } catch {
        throw ObservedTreeError("cannot encode observed AX tree: \(error.localizedDescription)")
    }
    return tree
}
