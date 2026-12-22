import AppKit
import CoreGraphics
import Foundation

let size = 1024
let colorSpace = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(
    data: nil,
    width: size,
    height: size,
    bitsPerComponent: 8,
    bytesPerRow: size * 4,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    fputs("Failed to create CGContext\n", stderr)
    exit(1)
}

let rect = CGRect(x: 0, y: 0, width: size, height: size)
ctx.clear(rect)

// macOS-style rounded squircle icon canvas with subtle inner padding (824x824 centered)
let inset: CGFloat = 100
let cardRect = rect.insetBy(dx: inset, dy: inset)
let cornerRadius: CGFloat = 185

func makeRoundedPath(_ r: CGRect, radius: CGFloat) -> CGPath {
    return CGPath(roundedRect: r, cornerWidth: radius, cornerHeight: radius, transform: nil)
}

let cardPath = makeRoundedPath(cardRect, radius: cornerRadius)

// Soft outer drop shadow
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -18), blur: 36, color: CGColor(red: 0.04, green: 0.07, blue: 0.18, alpha: 0.38))
ctx.addPath(cardPath)
ctx.setFillColor(CGColor(red: 0.11, green: 0.16, blue: 0.38, alpha: 1.0))
ctx.fillPath()
ctx.restoreGState()

// Clip to rounded rect for gradient & highlights
ctx.saveGState()
ctx.addPath(cardPath)
ctx.clip()

// Deep indigo -> cobalt -> electric azure diagonal gradient
let gradColors = [
    CGColor(red: 0.09, green: 0.12, blue: 0.32, alpha: 1.0),
    CGColor(red: 0.14, green: 0.27, blue: 0.62, alpha: 1.0),
    CGColor(red: 0.16, green: 0.49, blue: 0.88, alpha: 1.0),
] as CFArray
let gradLocations: [CGFloat] = [0.0, 0.52, 1.0]
if let gradient = CGGradient(colorsSpace: colorSpace, colors: gradColors, locations: gradLocations) {
    ctx.drawLinearGradient(
        gradient,
        start: CGPoint(x: cardRect.minX, y: cardRect.minY),
        end: CGPoint(x: cardRect.maxX, y: cardRect.maxY),
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )
}

// Subtle top radial glow
let glowColors = [
    CGColor(red: 0.45, green: 0.78, blue: 1.0, alpha: 0.35),
    CGColor(red: 0.45, green: 0.78, blue: 1.0, alpha: 0.0),
] as CFArray
if let glow = CGGradient(colorsSpace: colorSpace, colors: glowColors, locations: [0.0, 1.0]) {
    let center = CGPoint(x: cardRect.midX + 60, y: cardRect.maxY - 80)
    ctx.drawRadialGradient(glow, startCenter: center, startRadius: 0, endCenter: center, endRadius: 540, options: [])
}

// Subtle geometric branch grid lines in background
ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.07))
ctx.setLineWidth(6)
ctx.move(to: CGPoint(x: 240, y: 120))
ctx.addLine(to: CGPoint(x: 240, y: 920))
ctx.move(to: CGPoint(x: 784, y: 120))
ctx.addLine(to: CGPoint(x: 784, y: 920))
ctx.strokePath()

// Subtle inner top border highlight
ctx.addPath(cardPath)
ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.22))
ctx.setLineWidth(8)
ctx.strokePath()
ctx.restoreGState()

// Draw crisp white geometric Anchor + Branch Nodes motif
let cx: CGFloat = 512
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 20, color: CGColor(red: 0.02, green: 0.06, blue: 0.20, alpha: 0.40))

ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
ctx.setLineCap(.round)
ctx.setLineJoin(.round)

// Central vertical trunk shaft
ctx.setLineWidth(52)
ctx.move(to: CGPoint(x: cx, y: 248))
ctx.addLine(to: CGPoint(x: cx, y: 690))
ctx.strokePath()

// Curved anchor flukes (also evoking a symmetric branch merge arc)
ctx.setLineWidth(48)
let arcCenter = CGPoint(x: cx, y: 505)
let arcRadius: CGFloat = 225
ctx.addArc(center: arcCenter, radius: arcRadius, startAngle: CGFloat.pi * 1.12, endAngle: CGFloat.pi * 1.88, clockwise: false)
ctx.strokePath()

// Left & right arrowhead / fluke tips pointing up-inward as branch nodes
func drawCircle(x: CGFloat, y: CGFloat, r: CGFloat, fill: CGColor, stroke: CGColor? = nil, strokeWidth: CGFloat = 0) {
    let rct = CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2)
    ctx.setFillColor(fill)
    ctx.fillEllipse(in: rct)
    if let s = stroke, strokeWidth > 0 {
        ctx.setStrokeColor(s)
        ctx.setLineWidth(strokeWidth)
        ctx.strokeEllipse(in: rct)
    }
}

// Horizontal crossbar (branch connector)
ctx.setLineWidth(40)
ctx.move(to: CGPoint(x: cx - 122, y: 590))
ctx.addLine(to: CGPoint(x: cx + 122, y: 590))
ctx.strokePath()

// Diagonal branch curves from crossbar up to side commit nodes
let branchColor = CGColor(red: 0.72, green: 0.90, blue: 1.0, alpha: 0.96)
ctx.setStrokeColor(branchColor)
ctx.setLineWidth(30)
ctx.move(to: CGPoint(x: cx, y: 425))
ctx.addCurve(to: CGPoint(x: cx - 188, y: 635), control1: CGPoint(x: cx - 60, y: 465), control2: CGPoint(x: cx - 188, y: 520))
ctx.strokePath()

ctx.move(to: CGPoint(x: cx, y: 425))
ctx.addCurve(to: CGPoint(x: cx + 188, y: 635), control1: CGPoint(x: cx + 60, y: 465), control2: CGPoint(x: cx + 188, y: 520))
ctx.strokePath()

let white = CGColor(red: 1, green: 1, blue: 1, alpha: 1)
let deepBlue = CGColor(red: 0.12, green: 0.25, blue: 0.56, alpha: 1)
let cyanAccent = CGColor(red: 0.42, green: 0.85, blue: 1.0, alpha: 1)

// Top ring (commit HEAD)
drawCircle(x: cx, y: 742, r: 62, fill: white)
drawCircle(x: cx, y: 742, r: 28, fill: deepBlue)

// Left and right branch commit nodes
drawCircle(x: cx - 196, y: 642, r: 44, fill: white)
drawCircle(x: cx - 196, y: 642, r: 20, fill: cyanAccent)

drawCircle(x: cx + 196, y: 642, r: 44, fill: white)
drawCircle(x: cx + 196, y: 642, r: 20, fill: cyanAccent)

// Bottom anchor vertex (base revision)
drawCircle(x: cx, y: 248, r: 34, fill: white)

// Anchor fluke triangles (left and right tips of the bottom arc)
let leftAngle = CGFloat.pi * 1.12
let rightAngle = CGFloat.pi * 1.88
let lx = arcCenter.x + cos(leftAngle) * arcRadius
let ly = arcCenter.y + sin(leftAngle) * arcRadius
let rx = arcCenter.x + cos(rightAngle) * arcRadius
let ry = arcCenter.y + sin(rightAngle) * arcRadius

ctx.setFillColor(white)
let leftTip = CGMutablePath()
leftTip.move(to: CGPoint(x: lx - 22, y: ly + 42))
leftTip.addLine(to: CGPoint(x: lx + 42, y: ly - 4))
leftTip.addLine(to: CGPoint(x: lx - 26, y: ly - 30))
leftTip.closeSubpath()
ctx.addPath(leftTip)
ctx.fillPath()

let rightTip = CGMutablePath()
rightTip.move(to: CGPoint(x: rx + 22, y: ry + 42))
rightTip.addLine(to: CGPoint(x: rx - 42, y: ry - 4))
rightTip.addLine(to: CGPoint(x: rx + 26, y: ry - 30))
rightTip.closeSubpath()
ctx.addPath(rightTip)
ctx.fillPath()

ctx.restoreGState()

// Export PNG
guard let image = ctx.makeImage() else {
    fputs("Failed to make CGImage\n", stderr)
    exit(1)
}

let outputPath = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "source-1024.png"
let outputURL = URL(fileURLWithPath: outputPath)
let rep = NSBitmapImageRep(cgImage: image)
guard let pngData = rep.representation(using: .png, properties: [:]) else {
    fputs("Failed to encode PNG\n", stderr)
    exit(1)
}

do {
    try pngData.write(to: outputURL)
    print("Generated icon at \(outputPath)")
} catch {
    fputs("Failed to write PNG: \(error)\n", stderr)
    exit(1)
}
