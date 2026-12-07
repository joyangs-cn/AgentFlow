import Cocoa
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

func hexColor(_ hex: UInt32, alpha: CGFloat = 1.0) -> CGColor {
    let r = CGFloat((hex >> 16) & 0xFF) / 255.0
    let g = CGFloat((hex >> 8) & 0xFF) / 255.0
    let b = CGFloat(hex & 0xFF) / 255.0
    return CGColor(red: r, green: g, blue: b, alpha: alpha)
}

func makeSquirclePath(rect: CGRect, cornerRadius: CGFloat) -> CGPath {
    let path = CGMutablePath()
    let minX = rect.minX
    let maxX = rect.maxX
    let minY = rect.minY
    let maxY = rect.maxY
    let r = cornerRadius

    // Continuous-feel rounded rect using cubic Bezier smoothing near corners.
    let handle = r * 0.448
    path.move(to: CGPoint(x: minX + r, y: minY))
    path.addLine(to: CGPoint(x: maxX - r, y: minY))
    path.addCurve(
        to: CGPoint(x: maxX, y: minY + r),
        control1: CGPoint(x: maxX - handle, y: minY),
        control2: CGPoint(x: maxX, y: minY + handle)
    )
    path.addLine(to: CGPoint(x: maxX, y: maxY - r))
    path.addCurve(
        to: CGPoint(x: maxX - r, y: maxY),
        control1: CGPoint(x: maxX, y: maxY - handle),
        control2: CGPoint(x: maxX - handle, y: maxY)
    )
    path.addLine(to: CGPoint(x: minX + r, y: maxY))
    path.addCurve(
        to: CGPoint(x: minX, y: maxY - r),
        control1: CGPoint(x: minX + handle, y: maxY),
        control2: CGPoint(x: minX, y: maxY - handle)
    )
    path.addLine(to: CGPoint(x: minX, y: minY + r))
    path.addCurve(
        to: CGPoint(x: minX + r, y: minY),
        control1: CGPoint(x: minX, y: minY + handle),
        control2: CGPoint(x: minX + handle, y: minY)
    )
    path.closeSubpath()
    return path
}

func renderPulseCoreIcon(pixelSize: Int) -> CGImage? {
    let size = CGFloat(pixelSize)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: pixelSize,
        height: pixelSize,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high
    ctx.clear(CGRect(x: 0, y: 0, width: size, height: size))

    // Scale from 1024x1024 canonical design space.
    let s = size / 1024.0
    ctx.scaleBy(x: s, y: s)

    // Apple HIG squircle (~824x824 centered inside 1024x1024).
    let cardRect = CGRect(x: 100, y: 100, width: 824, height: 824)
    let cornerRadius: CGFloat = 186
    let squircle = makeSquirclePath(rect: cardRect, cornerRadius: cornerRadius)

    // Soft outer drop shadow.
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -18),
        blur: 36,
        color: CGColor(red: 0.02, green: 0.05, blue: 0.14, alpha: 0.42)
    )
    ctx.addPath(squircle)
    ctx.setFillColor(hexColor(0x0B132B))
    ctx.fillPath()
    ctx.restoreGState()

    // Clip to squircle for gradient + radial glow.
    ctx.saveGState()
    ctx.addPath(squircle)
    ctx.clip()

    // Diagonal background gradient: #0B132B -> #1E3A8A -> #2563EB -> #06B6D4
    let gradColors = [
        hexColor(0x0B132B),
        hexColor(0x1E3A8A),
        hexColor(0x2563EB),
        hexColor(0x06B6D4),
    ] as CFArray
    let locations: [CGFloat] = [0.0, 0.36, 0.72, 1.0]
    if let bgGrad = CGGradient(colorsSpace: colorSpace, colors: gradColors, locations: locations) {
        ctx.drawLinearGradient(
            bgGrad,
            start: CGPoint(x: 110, y: 110),
            end: CGPoint(x: 914, y: 914),
            options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
        )
    }

    // Radial cyan/sky glow near top-right orbital node + subtle center luminescence.
    let glowColors = [
        hexColor(0x67E8F9, alpha: 0.44),
        hexColor(0x22D3EE, alpha: 0.16),
        hexColor(0x06B6D4, alpha: 0.0),
    ] as CFArray
    if let radial = CGGradient(colorsSpace: colorSpace, colors: glowColors, locations: [0.0, 0.45, 1.0]) {
        ctx.drawRadialGradient(
            radial,
            startCenter: CGPoint(x: 690, y: 710),
            startRadius: 10,
            endCenter: CGPoint(x: 690, y: 710),
            endRadius: 430,
            options: []
        )
    }

    let deepVignette = [
        hexColor(0x0B132B, alpha: 0.0),
        hexColor(0x070D1F, alpha: 0.35),
    ] as CFArray
    if let vigGrad = CGGradient(colorsSpace: colorSpace, colors: deepVignette, locations: [0.45, 1.0]) {
        ctx.drawRadialGradient(
            vigGrad,
            startCenter: CGPoint(x: 512, y: 512),
            startRadius: 120,
            endCenter: CGPoint(x: 512, y: 512),
            endRadius: 580,
            options: [.drawsAfterEndLocation]
        )
    }

    // Subtle translucent inner rim stroke.
    ctx.addPath(makeSquirclePath(rect: cardRect.insetBy(dx: 5, dy: 5), cornerRadius: cornerRadius - 4))
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.22))
    ctx.setLineWidth(8)
    ctx.strokePath()

    // Orbital sync arc around center (512, 512), opening toward top-right node.
    let center = CGPoint(x: 512, y: 512)
    let arcRadius: CGFloat = 258
    let startDeg: CGFloat = 62
    let endDeg: CGFloat = 382

    // Outer faint echo arc
    ctx.saveGState()
    ctx.setLineCap(.round)
    ctx.addArc(
        center: center,
        radius: arcRadius + 30,
        startAngle: 125 * .pi / 180,
        endAngle: 335 * .pi / 180,
        clockwise: false
    )
    ctx.setStrokeColor(hexColor(0xA5F3FC, alpha: 0.22))
    ctx.setLineWidth(12)
    ctx.strokePath()
    ctx.restoreGState()

    // Primary orbital arc with glow
    ctx.saveGState()
    ctx.setShadow(
        offset: .zero,
        blur: 22,
        color: hexColor(0x67E8F9, alpha: 0.55)
    )
    ctx.setLineCap(.round)
    ctx.addArc(
        center: center,
        radius: arcRadius,
        startAngle: startDeg * .pi / 180,
        endAngle: endDeg * .pi / 180,
        clockwise: false
    )
    ctx.setStrokeColor(hexColor(0xE0F2FE, alpha: 0.90))
    ctx.setLineWidth(28)
    ctx.strokePath()
    ctx.restoreGState()

    // Glowing cyan orbital node at top-right (~42 deg in CoreGraphics bottom-left origin).
    let nodeAngle: CGFloat = 42 * .pi / 180
    let nodeCenter = CGPoint(
        x: center.x + arcRadius * cos(nodeAngle),
        y: center.y + arcRadius * sin(nodeAngle)
    )

    // Node halo
    ctx.saveGState()
    let haloColors = [
        hexColor(0x67E8F9, alpha: 0.85),
        hexColor(0x22D3EE, alpha: 0.30),
        hexColor(0x06B6D4, alpha: 0.0),
    ] as CFArray
    if let haloGrad = CGGradient(colorsSpace: colorSpace, colors: haloColors, locations: [0.0, 0.5, 1.0]) {
        ctx.drawRadialGradient(
            haloGrad,
            startCenter: nodeCenter,
            startRadius: 6,
            endCenter: nodeCenter,
            endRadius: 72,
            options: []
        )
    }
    ctx.restoreGState()

    // Crisp node core
    ctx.saveGState()
    ctx.setShadow(offset: .zero, blur: 18, color: hexColor(0x67E8F9, alpha: 0.95))
    ctx.setFillColor(hexColor(0x67E8F9))
    ctx.fillEllipse(in: CGRect(x: nodeCenter.x - 32, y: nodeCenter.y - 32, width: 64, height: 64))
    ctx.setFillColor(hexColor(0xFFFFFF, alpha: 0.95))
    ctx.fillEllipse(in: CGRect(x: nodeCenter.x - 14, y: nodeCenter.y - 14, width: 28, height: 28))
    ctx.restoreGState()

    // 3 ascending rounded telemetry pulse columns inside the orbital ring.
    // Bottom-aligned around y=354 so they ascend left-to-right cleanly.
    struct PulseBar {
        let x: CGFloat
        let y: CGFloat
        let w: CGFloat
        let h: CGFloat
        let topColor: CGColor
        let bottomColor: CGColor
    }
    let bars = [
        PulseBar(x: 356, y: 360, w: 72, h: 174, topColor: hexColor(0xFFFFFF), bottomColor: hexColor(0xBAE6FD)),
        PulseBar(x: 476, y: 360, w: 72, h: 256, topColor: hexColor(0xFFFFFF), bottomColor: hexColor(0xCCFBF1)),
        PulseBar(x: 596, y: 360, w: 72, h: 328, topColor: hexColor(0xFFFFFF), bottomColor: hexColor(0xA5F3FC)),
    ]

    for bar in bars {
        let barRect = CGRect(x: bar.x, y: bar.y, width: bar.w, height: bar.h)
        let barPath = CGPath(roundedRect: barRect, cornerWidth: bar.w / 2.0, cornerHeight: bar.w / 2.0, transform: nil)

        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -8), blur: 18, color: hexColor(0x0B132B, alpha: 0.35))
        ctx.addPath(barPath)
        ctx.setFillColor(hexColor(0xFFFFFF))
        ctx.fillPath()
        ctx.restoreGState()

        ctx.saveGState()
        ctx.addPath(barPath)
        ctx.clip()
        if let barGrad = CGGradient(
            colorsSpace: colorSpace,
            colors: [bar.bottomColor, bar.topColor] as CFArray,
            locations: [0.0, 1.0]
        ) {
            ctx.drawLinearGradient(
                barGrad,
                start: CGPoint(x: barRect.midX, y: barRect.minY),
                end: CGPoint(x: barRect.midX, y: barRect.maxY),
                options: []
            )
        }
        ctx.restoreGState()
    }

    ctx.restoreGState() // end squircle clip
    return ctx.makeImage()
}

func writePNG(_ image: CGImage, to url: URL) throws {
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        throw NSError(domain: "GenerateIcons", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to create PNG destination at \(url.path)"])
    }
    CGImageDestinationAddImage(dest, image, nil)
    if !CGImageDestinationFinalize(dest) {
        throw NSError(domain: "GenerateIcons", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to write PNG at \(url.path)"])
    }
}

let scriptURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
let macosDir: URL
if FileManager.default.fileExists(atPath: URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("macos/Info.plist").path) {
    macosDir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("macos", isDirectory: true)
} else {
    macosDir = scriptURL.deletingLastPathComponent()
}
let pluginRoot = macosDir.deletingLastPathComponent()
let assetsDir = pluginRoot.appendingPathComponent("assets", isDirectory: true)
try FileManager.default.createDirectory(at: assetsDir, withIntermediateDirectories: true)

let masterPNGURL = assetsDir.appendingPathComponent("app-icon-1024.png")
guard let masterImg = renderPulseCoreIcon(pixelSize: 1024) else {
    fputs("Failed to render 1024x1024 icon\n", stderr)
    exit(1)
}
try writePNG(masterImg, to: masterPNGURL)
print("Generated \(masterPNGURL.path)")

let iconsetDir = FileManager.default.temporaryDirectory.appendingPathComponent("AgentReporter-\(UUID().uuidString).iconset", isDirectory: true)
try FileManager.default.createDirectory(at: iconsetDir, withIntermediateDirectories: true)
defer {
    try? FileManager.default.removeItem(at: iconsetDir)
}

let iconsetSpecs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (filename, px) in iconsetSpecs {
    guard let img = renderPulseCoreIcon(pixelSize: px) else {
        fputs("Failed to render \(filename)\n", stderr)
        exit(1)
    }
    try writePNG(img, to: iconsetDir.appendingPathComponent(filename))
}

let icnsURL = macosDir.appendingPathComponent("AppIcon.icns")
let proc = Process()
proc.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
proc.arguments = ["-c", "icns", iconsetDir.path, "-o", icnsURL.path]
try proc.run()
proc.waitUntilExit()
if proc.terminationStatus != 0 {
    fputs("iconutil exited with status \(proc.terminationStatus)\n", stderr)
    exit(proc.terminationStatus)
}
print("Generated \(icnsURL.path)")
