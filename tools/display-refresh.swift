import AppKit
import CoreGraphics
import Foundation

struct ModeInfo: Codable {
    let modeId: Int32
    let width: Int
    let height: Int
    let pixelWidth: Int
    let pixelHeight: Int
    let refreshRate: Double
    let ioFlags: UInt32
    let usable: Bool
}

struct BoundsInfo: Codable {
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

struct DisplayInfo: Codable {
    let id: UInt32
    let name: String
    let builtin: Bool
    let main: Bool
    let bounds: BoundsInfo
    let edr: Double
    let maxPotentialEdr: Double
    let maxFps: Int
    let current: ModeInfo
    let modes: [ModeInfo]
}

struct WindowInfo: Codable {
    let owner: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let zIndex: Int
}

struct InspectOutput: Codable {
    let ok: Bool
    let displays: [DisplayInfo]
    let windows: [WindowInfo]
}

struct SetOutput: Codable {
    let ok: Bool
    let changed: Bool
    let verified: Bool
    let displayId: UInt32
    let displayName: String
    let builtin: Bool
    let edrBefore: Double
    let edrAfter: Double
    let before: ModeInfo?
    let after: ModeInfo?
    let error: String?
}

let defaultModeFlagMask: UInt32 = 0x4 // kDisplayModeDefaultFlag

func makeModeInfo(_ m: CGDisplayMode) -> ModeInfo {
    ModeInfo(
        modeId: m.ioDisplayModeID,
        width: m.width,
        height: m.height,
        pixelWidth: m.pixelWidth,
        pixelHeight: m.pixelHeight,
        refreshRate: m.refreshRate,
        ioFlags: m.ioFlags,
        usable: m.isUsableForDesktopGUI()
    )
}

func screenForDisplay(_ displayId: CGDirectDisplayID) -> NSScreen? {
    NSScreen.screens.first { screen in
        let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        return num?.uint32Value == displayId
    }
}

func allModes(for displayId: CGDirectDisplayID) -> [CGDisplayMode] {
    let opts = [kCGDisplayShowDuplicateLowResolutionModes: kCFBooleanTrue] as CFDictionary
    return (CGDisplayCopyAllDisplayModes(displayId, opts) as? [CGDisplayMode]) ?? []
}

func compatibleModes(for displayId: CGDirectDisplayID, matching cur: CGDisplayMode) -> [CGDisplayMode] {
    let curFlags = cur.ioFlags & ~defaultModeFlagMask
    var byId: [Int32: CGDisplayMode] = [:]
    for m in allModes(for: displayId) {
        guard m.width == cur.width,
              m.height == cur.height,
              m.pixelWidth == cur.pixelWidth,
              m.pixelHeight == cur.pixelHeight,
              (m.ioFlags & ~defaultModeFlagMask) == curFlags,
              m.isUsableForDesktopGUI()
        else { continue }
        byId[m.ioDisplayModeID] = m
    }
    byId[cur.ioDisplayModeID] = cur
    return byId.values.sorted { a, b in
        if abs(a.refreshRate - b.refreshRate) > 0.001 {
            return a.refreshRate < b.refreshRate
        }
        return a.ioDisplayModeID < b.ioDisplayModeID
    }
}

func activeDisplays() -> [CGDirectDisplayID] {
    var count: UInt32 = 0
    var list = [CGDirectDisplayID](repeating: 0, count: 16)
    guard CGGetActiveDisplayList(16, &list, &count) == .success else { return [] }
    return Array(list.prefix(Int(count)))
}

func browserWindows() -> [WindowInfo] {
    let tracked: Set<String> = [
        "Google Chrome",
        "Google Chrome Canary",
        "Chromium",
        "Safari",
        "Safari Technology Preview",
        "Orion",
        "Microsoft Edge",
        "Firefox",
        "Brave Browser",
        "Arc",
    ]
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var out: [WindowInfo] = []
    var z = 0
    for item in list {
        guard let owner = item[kCGWindowOwnerName as String] as? String,
              tracked.contains(owner),
              let layer = item[kCGWindowLayer as String] as? Int,
              layer == 0,
              let bounds = item[kCGWindowBounds as String] as? [String: Any],
              let x = (bounds["X"] as? NSNumber)?.doubleValue,
              let y = (bounds["Y"] as? NSNumber)?.doubleValue,
              let w = (bounds["Width"] as? NSNumber)?.doubleValue,
              let h = (bounds["Height"] as? NSNumber)?.doubleValue,
              w >= 200, h >= 150
        else { continue }
        out.append(WindowInfo(owner: owner, x: x, y: y, w: w, h: h, zIndex: z))
        z += 1
    }
    return out
}

func printJSON<T: Encodable>(_ value: T) {
    let enc = JSONEncoder()
    enc.outputFormatting = [.sortedKeys]
    if let data = try? enc.encode(value), let str = String(data: data, encoding: .utf8) {
        print(str)
    }
}

func runInspect() -> Int32 {
    _ = NSApplication.shared
    var infos: [DisplayInfo] = []
    for d in activeDisplays() {
        guard let cur = CGDisplayCopyDisplayMode(d) else { continue }
        let b = CGDisplayBounds(d)
        let screen = screenForDisplay(d)
        let modes = compatibleModes(for: d, matching: cur).map(makeModeInfo)
        infos.append(DisplayInfo(
            id: d,
            name: screen?.localizedName ?? "Display \(d)",
            builtin: CGDisplayIsBuiltin(d) != 0,
            main: CGDisplayIsMain(d) != 0,
            bounds: BoundsInfo(x: Double(b.origin.x), y: Double(b.origin.y), w: Double(b.size.width), h: Double(b.size.height)),
            edr: Double(screen?.maximumExtendedDynamicRangeColorComponentValue ?? 1.0),
            maxPotentialEdr: Double(screen?.maximumPotentialExtendedDynamicRangeColorComponentValue ?? 1.0),
            maxFps: screen?.maximumFramesPerSecond ?? 0,
            current: makeModeInfo(cur),
            modes: modes
        ))
    }
    printJSON(InspectOutput(ok: true, displays: infos, windows: browserWindows()))
    return 0
}

func argValue(_ args: [String], _ flag: String) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

func runSet(_ args: [String]) -> Int32 {
    _ = NSApplication.shared
    guard let dStr = argValue(args, "--display"), let displayId = UInt32(dStr) else {
        printJSON(SetOutput(ok: false, changed: false, verified: false, displayId: 0, displayName: "", builtin: false, edrBefore: 1, edrAfter: 1, before: nil, after: nil, error: "missing --display"))
        return 2
    }
    guard activeDisplays().contains(displayId), let beforeMode = CGDisplayCopyDisplayMode(displayId) else {
        printJSON(SetOutput(ok: false, changed: false, verified: false, displayId: displayId, displayName: "", builtin: false, edrBefore: 1, edrAfter: 1, before: nil, after: nil, error: "display not active"))
        return 1
    }
    let screenBefore = screenForDisplay(displayId)
    let displayName = screenBefore?.localizedName ?? "Display \(displayId)"
    let builtin = CGDisplayIsBuiltin(displayId) != 0
    let edrBefore = Double(screenBefore?.maximumExtendedDynamicRangeColorComponentValue ?? 1.0)
    let beforeInfo = makeModeInfo(beforeMode)

    let candidates = compatibleModes(for: displayId, matching: beforeMode)
    var target: CGDisplayMode? = nil
    if let mStr = argValue(args, "--mode"), let wantId = Int32(mStr) {
        target = allModes(for: displayId).first { $0.ioDisplayModeID == wantId }
    } else if let hzStr = argValue(args, "--hz"), let wantHz = Double(hzStr) {
        target = candidates
            .filter { abs($0.refreshRate - wantHz) <= 0.12 }
            .min { abs($0.refreshRate - wantHz) < abs($1.refreshRate - wantHz) }
    } else {
        printJSON(SetOutput(ok: false, changed: false, verified: false, displayId: displayId, displayName: displayName, builtin: builtin, edrBefore: edrBefore, edrAfter: edrBefore, before: beforeInfo, after: beforeInfo, error: "missing --mode or --hz"))
        return 2
    }

    guard let targetMode = target else {
        printJSON(SetOutput(ok: false, changed: false, verified: false, displayId: displayId, displayName: displayName, builtin: builtin, edrBefore: edrBefore, edrAfter: edrBefore, before: beforeInfo, after: beforeInfo, error: "matching display mode not found"))
        return 1
    }

    if targetMode.ioDisplayModeID == beforeMode.ioDisplayModeID {
        printJSON(SetOutput(ok: true, changed: false, verified: true, displayId: displayId, displayName: displayName, builtin: builtin, edrBefore: edrBefore, edrAfter: edrBefore, before: beforeInfo, after: beforeInfo, error: nil))
        return 0
    }

    var config: CGDisplayConfigRef?
    let beginErr = CGBeginDisplayConfiguration(&config)
    guard beginErr == .success, let cfg = config else {
        printJSON(SetOutput(ok: false, changed: false, verified: false, displayId: displayId, displayName: displayName, builtin: builtin, edrBefore: edrBefore, edrAfter: edrBefore, before: beforeInfo, after: beforeInfo, error: "CGBeginDisplayConfiguration failed (\(beginErr.rawValue))"))
        return 1
    }
    let cfgErr = CGConfigureDisplayWithDisplayMode(cfg, displayId, targetMode, nil)
    if cfgErr != .success {
        CGCancelDisplayConfiguration(cfg)
        printJSON(SetOutput(ok: false, changed: false, verified: false, displayId: displayId, displayName: displayName, builtin: builtin, edrBefore: edrBefore, edrAfter: edrBefore, before: beforeInfo, after: beforeInfo, error: "CGConfigureDisplayWithDisplayMode failed (\(cfgErr.rawValue))"))
        return 1
    }
    let completeErr = CGCompleteDisplayConfiguration(cfg, .forSession)
    if completeErr != .success {
        printJSON(SetOutput(ok: false, changed: false, verified: false, displayId: displayId, displayName: displayName, builtin: builtin, edrBefore: edrBefore, edrAfter: edrBefore, before: beforeInfo, after: beforeInfo, error: "CGCompleteDisplayConfiguration failed (\(completeErr.rawValue))"))
        return 1
    }

    Thread.sleep(forTimeInterval: 0.15)
    let afterMode = CGDisplayCopyDisplayMode(displayId)
    let afterInfo = afterMode.map(makeModeInfo)
    let verified = afterMode?.ioDisplayModeID == targetMode.ioDisplayModeID
    let screenAfter = screenForDisplay(displayId)
    let edrAfter = screenAfter.map { Double($0.maximumExtendedDynamicRangeColorComponentValue) } ?? edrBefore

    printJSON(SetOutput(
        ok: verified,
        changed: true,
        verified: verified,
        displayId: displayId,
        displayName: displayName,
        builtin: builtin,
        edrBefore: edrBefore,
        edrAfter: edrAfter,
        before: beforeInfo,
        after: afterInfo,
        error: verified ? nil : "post-switch verification mismatch"
    ))
    return verified ? 0 : 1
}

final class ToastView: NSView {
    private let accentColor: NSColor
    private let titleLabel: NSTextField
    private let subtitleLabel: NSTextField

    init(title: String, subtitle: String, accent: String) {
        switch accent {
        case "restore":
            self.accentColor = NSColor(calibratedRed: 156/255, green: 195/255, blue: 245/255, alpha: 1.0)
        case "note":
            self.accentColor = NSColor(calibratedRed: 239/255, green: 187/255, blue: 115/255, alpha: 1.0)
        default:
            self.accentColor = NSColor(calibratedRed: 134/255, green: 217/255, blue: 162/255, alpha: 1.0)
        }

        let titleFont = NSFont.monospacedDigitSystemFont(ofSize: 13.5, weight: .semibold)
        let subFont = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)

        self.titleLabel = NSTextField(labelWithString: title)
        self.titleLabel.font = titleFont
        self.titleLabel.textColor = NSColor(calibratedRed: 244/255, green: 245/255, blue: 247/255, alpha: 1.0)
        self.titleLabel.lineBreakMode = .byTruncatingTail

        self.subtitleLabel = NSTextField(labelWithString: subtitle)
        self.subtitleLabel.font = subFont
        self.subtitleLabel.textColor = NSColor(calibratedRed: 191/255, green: 196/255, blue: 204/255, alpha: 1.0)
        self.subtitleLabel.lineBreakMode = .byTruncatingTail

        let titleW = ceil((title as NSString).size(withAttributes: [.font: titleFont]).width)
        let subW = ceil((subtitle as NSString).size(withAttributes: [.font: subFont]).width)
        let contentW = min(max(max(titleW, subW), 160), 380)
        let width = contentW + 46
        let height: CGFloat = subtitle.isEmpty ? 42 : 58

        super.init(frame: NSRect(x: 0, y: 0, width: width, height: height))
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedRed: 23/255, green: 25/255, blue: 28/255, alpha: 0.94).cgColor
        layer?.cornerRadius = 12
        layer?.borderWidth = 1
        layer?.borderColor = NSColor(calibratedRed: 69/255, green: 75/255, blue: 84/255, alpha: 0.95).cgColor

        let dot = NSView(frame: NSRect(x: 15, y: (height - 8) / 2, width: 8, height: 8))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 4
        dot.layer?.backgroundColor = accentColor.cgColor
        addSubview(dot)

        if subtitle.isEmpty {
            titleLabel.frame = NSRect(x: 31, y: 12, width: contentW + 6, height: 18)
            addSubview(titleLabel)
        } else {
            titleLabel.frame = NSRect(x: 31, y: 30, width: contentW + 6, height: 18)
            subtitleLabel.frame = NSRect(x: 31, y: 11, width: contentW + 6, height: 16)
            addSubview(titleLabel)
            addSubview(subtitleLabel)
        }
    }

    required init?(coder: NSCoder) { fatalError("unsupported") }
}

func runNotify(_ args: [String]) -> Int32 {
    let title = argValue(args, "--title") ?? "Display refresh updated"
    let subtitle = argValue(args, "--subtitle") ?? ""
    let accent = argValue(args, "--accent") ?? "match"
    let delay = Double(argValue(args, "--delay") ?? "0") ?? 0
    let duration = max(1.0, min(12.0, Double(argValue(args, "--duration") ?? "4.2") ?? 4.2))
    let displayId = argValue(args, "--display").flatMap(UInt32.init)

    if delay > 0 {
        Thread.sleep(forTimeInterval: min(delay, 6.0))
    }

    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)

    let targetScreen = displayId.flatMap(screenForDisplay) ?? NSScreen.main ?? NSScreen.screens.first
    guard let screen = targetScreen else { return 0 }

    let content = ToastView(title: title, subtitle: subtitle, accent: accent)
    let size = content.frame.size
    let sf = screen.frame
    let x = round(sf.midX - size.width / 2)
    let y = round(sf.maxY - size.height - 44)
    let rect = NSRect(x: x, y: y, width: size.width, height: size.height)

    let panel = NSPanel(
        contentRect: rect,
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.level = .screenSaver
    panel.ignoresMouseEvents = true
    panel.isFloatingPanel = true
    panel.hidesOnDeactivate = false
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.contentView = content
    panel.alphaValue = 0
    panel.orderFrontRegardless()

    NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = 0.22
        panel.animator().alphaValue = 1.0
    }

    DispatchQueue.main.asyncAfter(deadline: .now() + duration) {
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.35
            panel.animator().alphaValue = 0.0
        }, completionHandler: {
            panel.orderOut(nil)
            app.terminate(nil)
        })
    }

    app.run()
    return 0
}

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else {
    fputs("usage: display-refresh <inspect|set|notify> ...\n", stderr)
    exit(2)
}

switch cmd {
case "inspect":
    exit(runInspect())
case "set":
    exit(runSet(Array(args.dropFirst())))
case "notify":
    exit(runNotify(Array(args.dropFirst())))
default:
    fputs("unknown command: \(cmd)\n", stderr)
    exit(2)
}
