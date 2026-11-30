// Regenerates assets/icons/*.png: the Switchboard app icon (1024px, the source of the notifier's .icns) and one 256px badge per
// notification kind (the -contentImage of a banner). Run from the repo root:
//
//   swift scripts/icons.swift [outDir]        (outDir defaults to assets/icons)
//
// Pure AppKit / CoreGraphics drawing plus SF Symbols; nothing else to install. The files are committed: only run this to change them.
// If swift stops at "redefinition of module 'SwiftBridging'" the Command Line Tools carry two copies of one module map
// (reinstall them: xcode-select --install); the build is not at fault.
import AppKit

// ---------- helpers: everything is drawn on a 1024-unit canvas and scaled to the pixel size ----------

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> NSColor {
  NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: a)
}

func render(pixels: Int, to url: URL, _ draw: () -> Void) {
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
                             hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  rep.size = NSSize(width: pixels, height: pixels)
  NSGraphicsContext.saveGraphicsState()
  let ctx = NSGraphicsContext(bitmapImageRep: rep)!
  NSGraphicsContext.current = ctx
  ctx.imageInterpolation = .high
  ctx.cgContext.scaleBy(x: CGFloat(pixels) / 1024, y: CGFloat(pixels) / 1024)
  draw()
  NSGraphicsContext.restoreGraphicsState()
  try! rep.representation(using: .png, properties: [:])!.write(to: url)
}

func lighten(_ c: NSColor, _ t: CGFloat) -> NSColor { c.blended(withFraction: t, of: .white) ?? c }
func darken(_ c: NSColor, _ t: CGFloat) -> NSColor { c.blended(withFraction: t, of: .black) ?? c }

func withShadow(blur: CGFloat, dy: CGFloat, color: NSColor, _ body: () -> Void) {
  NSGraphicsContext.saveGraphicsState()
  let s = NSShadow()
  s.shadowBlurRadius = blur
  s.shadowOffset = NSSize(width: 0, height: -dy)
  s.shadowColor = color
  s.set()
  body()
  NSGraphicsContext.restoreGraphicsState()
}

/// The macOS-style rounded square: 824 units inside the 1024 canvas, the corner radius of the system icon grid.
let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
let tilePath = NSBezierPath(roundedRect: tile, xRadius: 184, yRadius: 184)

func fillTile(top: NSColor, bottom: NSColor) {
  withShadow(blur: 28, dy: 14, color: NSColor(white: 0, alpha: 0.32)) {
    NSGradient(starting: top, ending: bottom)!.draw(in: tilePath, angle: -90)
  }
  // a thin lighter rim along the top edge, the way system icons catch light
  NSGraphicsContext.saveGraphicsState()
  tilePath.addClip()
  let rim = NSBezierPath(roundedRect: tile.insetBy(dx: 3, dy: 3), xRadius: 181, yRadius: 181)
  rim.lineWidth = 6
  NSGradient(colors: [NSColor(white: 1, alpha: 0.11), NSColor(white: 1, alpha: 0)])!.draw(in: tile, angle: -90)
  NSGraphicsContext.restoreGraphicsState()
  NSGraphicsContext.saveGraphicsState()
  tilePath.addClip()
  NSColor(white: 1, alpha: 0.18).setStroke()
  rim.stroke()
  NSGraphicsContext.restoreGraphicsState()
}

// ---------- the app icon: a patch panel with three cables ----------

func drawJack(at c: NSPoint, lit: NSColor?) {
  let outer = NSBezierPath(ovalIn: NSRect(x: c.x - 62, y: c.y - 62, width: 124, height: 124))
  NSGradient(starting: rgb(0x8A97B5), ending: rgb(0x3A4663))!.draw(in: outer, angle: -90)
  let well = NSBezierPath(ovalIn: NSRect(x: c.x - 44, y: c.y - 44, width: 88, height: 88))
  NSGradient(starting: rgb(0x05080F), ending: rgb(0x151C2E))!.draw(in: well, angle: -90)
  if let lit = lit {
    let led = NSBezierPath(ovalIn: NSRect(x: c.x - 11, y: c.y + 84, width: 22, height: 22))
    withShadow(blur: 18, dy: 0, color: lit.withAlphaComponent(0.9)) { lit.setFill(); led.fill() }
  }
}

func cable(from a: NSPoint, to b: NSPoint, color: NSColor, sag: CGFloat) {
  let p = NSBezierPath()
  p.move(to: a)
  p.curve(to: b, controlPoint1: NSPoint(x: a.x, y: a.y - sag), controlPoint2: NSPoint(x: b.x, y: b.y + sag))
  p.lineCapStyle = .round
  withShadow(blur: 14, dy: 8, color: NSColor(white: 0, alpha: 0.5)) {
    p.lineWidth = 34
    darken(color, 0.35).setStroke()
    p.stroke()
  }
  p.lineWidth = 26
  color.setStroke()
  p.stroke()
  // a highlight along the cable
  p.lineWidth = 7
  lighten(color, 0.55).withAlphaComponent(0.55).setStroke()
  let hl = NSAffineTransform()
  hl.translateX(by: -5, yBy: 5)
  let hp = p.copy() as! NSBezierPath
  hp.transform(using: hl as AffineTransform)
  hp.stroke()
  for e in [a, b] {
    let plug = NSBezierPath(ovalIn: NSRect(x: e.x - 38, y: e.y - 38, width: 76, height: 76))
    NSGradient(starting: lighten(color, 0.25), ending: darken(color, 0.25))!.draw(in: plug, angle: -90)
    let cap = NSBezierPath(ovalIn: NSRect(x: e.x - 17, y: e.y - 17, width: 34, height: 34))
    NSColor(white: 0, alpha: 0.35).setFill()
    cap.fill()
  }
}

func drawAppIcon() {
  fillTile(top: rgb(0x26355C), bottom: rgb(0x0A1020))
  // faint panel plate
  let plate = NSBezierPath(roundedRect: NSRect(x: 196, y: 262, width: 632, height: 500), xRadius: 54, yRadius: 54)
  NSColor(white: 1, alpha: 0.05).setFill()
  plate.fill()
  NSColor(white: 1, alpha: 0.09).setStroke()
  plate.lineWidth = 3
  plate.stroke()
  let xs: [CGFloat] = [296, 432, 592, 728]
  let amber = rgb(0xFFB02E), green = rgb(0x3DDC97), blue = rgb(0x5AA9FF)
  let top: [NSColor?] = [amber, nil, green, blue]
  for (i, x) in xs.enumerated() {
    drawJack(at: NSPoint(x: x, y: 640), lit: top[i])
    drawJack(at: NSPoint(x: x, y: 384), lit: nil)
  }
  cable(from: NSPoint(x: xs[0], y: 640), to: NSPoint(x: xs[2], y: 384), color: amber, sag: 210)
  cable(from: NSPoint(x: xs[2], y: 640), to: NSPoint(x: xs[0], y: 384), color: green, sag: 210)
  cable(from: NSPoint(x: xs[3], y: 640), to: NSPoint(x: xs[3], y: 384), color: blue, sag: 120)
}

// ---------- the badges ----------

func symbol(_ name: String, weight: NSFont.Weight = .bold) -> NSImage {
  guard let base = NSImage(systemSymbolName: name, accessibilityDescription: nil) else { fatalError("no SF Symbol " + name) }
  let cfg = NSImage.SymbolConfiguration(pointSize: 600, weight: weight)
  let img = base.withSymbolConfiguration(cfg)!
  let out = NSImage(size: img.size)
  out.lockFocus()
  let r = NSRect(origin: .zero, size: img.size)
  img.draw(in: r)
  NSColor.white.set()
  r.fill(using: .sourceIn)
  out.unlockFocus()
  return out
}

func drawSymbol(_ img: NSImage, box: CGFloat, dy: CGFloat = 0) {
  let s = min(box / img.size.width, box / img.size.height)
  let w = img.size.width * s, h = img.size.height * s
  let r = NSRect(x: 512 - w / 2, y: 512 - h / 2 + dy, width: w, height: h)
  withShadow(blur: 22, dy: 10, color: NSColor(white: 0, alpha: 0.28)) {
    img.draw(in: r, from: .zero, operation: .sourceOver, fraction: 1)
  }
}

/// A small rocket (SF Symbols has none): body, window, two fins and a flame, pointing up and to the right.
func rocketPath() -> NSBezierPath {
  let p = NSBezierPath()
  // body
  p.move(to: NSPoint(x: 0, y: 300))
  p.curve(to: NSPoint(x: 110, y: 90), controlPoint1: NSPoint(x: 70, y: 250), controlPoint2: NSPoint(x: 110, y: 170))
  p.line(to: NSPoint(x: 110, y: -90))
  p.line(to: NSPoint(x: -110, y: -90))
  p.line(to: NSPoint(x: -110, y: 90))
  p.curve(to: NSPoint(x: 0, y: 300), controlPoint1: NSPoint(x: -110, y: 170), controlPoint2: NSPoint(x: -70, y: 250))
  p.close()
  // fins
  let l = NSBezierPath()
  l.move(to: NSPoint(x: -100, y: 40)); l.line(to: NSPoint(x: -215, y: -110)); l.line(to: NSPoint(x: -215, y: -190)); l.line(to: NSPoint(x: -100, y: -90)); l.close()
  let r = NSBezierPath()
  r.move(to: NSPoint(x: 100, y: 40)); r.line(to: NSPoint(x: 215, y: -110)); r.line(to: NSPoint(x: 215, y: -190)); r.line(to: NSPoint(x: 100, y: -90)); r.close()
  p.append(l); p.append(r)
  // nozzle
  p.append(NSBezierPath(roundedRect: NSRect(x: -60, y: -130, width: 120, height: 44), xRadius: 14, yRadius: 14))
  return p
}

func drawRocket(accent: NSColor, sparkle: Bool) {
  NSGraphicsContext.saveGraphicsState()
  let t = NSAffineTransform()
  t.translateX(by: 512, yBy: 548)
  t.rotate(byDegrees: -40)
  t.scale(by: 1.02)
  t.concat()
  // flame behind the body
  let flame = NSBezierPath()
  flame.move(to: NSPoint(x: -52, y: -130)); flame.curve(to: NSPoint(x: 0, y: -330), controlPoint1: NSPoint(x: -60, y: -230), controlPoint2: NSPoint(x: -20, y: -290))
  flame.curve(to: NSPoint(x: 52, y: -130), controlPoint1: NSPoint(x: 20, y: -290), controlPoint2: NSPoint(x: 60, y: -230)); flame.close()
  rgb(0xFFE08A).setFill()
  flame.fill()
  withShadow(blur: 22, dy: 10, color: NSColor(white: 0, alpha: 0.28)) {
    NSColor.white.setFill()
    rocketPath().fill()
  }
  // window
  let win = NSBezierPath(ovalIn: NSRect(x: -52, y: 70, width: 104, height: 104))
  accent.setFill()
  win.fill()
  NSGraphicsContext.restoreGraphicsState()
  if sparkle {
    for (x, y, s) in [(770.0, 760.0, 64.0), (270.0, 300.0, 44.0)] {
      let st = NSBezierPath()
      let c = NSPoint(x: x, y: y)
      st.move(to: NSPoint(x: c.x, y: c.y + s)); st.curve(to: NSPoint(x: c.x + s, y: c.y), controlPoint1: NSPoint(x: c.x, y: c.y + s / 4), controlPoint2: NSPoint(x: c.x + s / 4, y: c.y))
      st.curve(to: NSPoint(x: c.x, y: c.y - s), controlPoint1: NSPoint(x: c.x + s / 4, y: c.y), controlPoint2: NSPoint(x: c.x, y: c.y - s / 4))
      st.curve(to: NSPoint(x: c.x - s, y: c.y), controlPoint1: NSPoint(x: c.x, y: c.y - s / 4), controlPoint2: NSPoint(x: c.x - s / 4, y: c.y))
      st.curve(to: NSPoint(x: c.x, y: c.y + s), controlPoint1: NSPoint(x: c.x - s / 4, y: c.y), controlPoint2: NSPoint(x: c.x, y: c.y + s / 4))
      NSColor.white.setFill()
      st.fill()
    }
  }
}

struct Badge {
  let file: String
  let top: UInt32
  let bottom: UInt32
  let draw: () -> Void
}

let badges: [Badge] = [
  Badge(file: "needs-you", top: 0xFFC247, bottom: 0xE8800C) { drawSymbol(symbol("hand.raised.fill"), box: 470, dy: -6) },
  Badge(file: "done", top: 0x4FDB8A, bottom: 0x15985A) { drawSymbol(symbol("checkmark", weight: .heavy), box: 440) },
  Badge(file: "failed", top: 0xFF6B6B, bottom: 0xC3262E) { drawSymbol(symbol("xmark", weight: .heavy), box: 400) },
  Badge(file: "pipeline-failed", top: 0xF0586F, bottom: 0x8E1735) { drawSymbol(symbol("exclamationmark.triangle.fill"), box: 460, dy: 6) },
  Badge(file: "merged", top: 0xA97BFF, bottom: 0x5B35C9) { drawSymbol(symbol("arrow.triangle.merge", weight: .heavy), box: 440) },
  Badge(file: "deployed-staging", top: 0x5AB4FF, bottom: 0x1F63D8) { drawRocket(accent: rgb(0x2A6FE0), sparkle: false) },
  Badge(file: "released-production", top: 0xFFD45C, bottom: 0xD08A0A) { drawRocket(accent: rgb(0xC77B08), sparkle: true) },
  Badge(file: "review", top: 0x3FD0C9, bottom: 0x1B6F9E) { drawSymbol(symbol("eye.fill"), box: 500) },
]

// ---------- main ----------

let outDir = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "assets/icons", isDirectory: true)
try! FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

render(pixels: 1024, to: outDir.appendingPathComponent("app.png")) { drawAppIcon() }
for b in badges {
  render(pixels: 256, to: outDir.appendingPathComponent(b.file + ".png")) {
    fillTile(top: rgb(b.top), bottom: rgb(b.bottom))
    b.draw()
  }
}
print("wrote app.png + " + String(badges.count) + " badges to " + outDir.path)
