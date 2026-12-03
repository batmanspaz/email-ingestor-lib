// vision-ocr.swift — local Apple Vision OCR CLI for the #2945 local-first PII pipeline (plan §1a, §4 R1).
//
// Reads ONE document (PDF or image) from stdin, recognises text on this Mac with VNRecognizeTextRequest at
// .accurate with language correction OFF (it "corrects" digits), and writes JSON to stdout:
//   {"engine":"vision","pages":[{"page":1,"width":W,"height":H,"lines":[{"text":..,"confidence":..,"box":{x,y,w,h}}]}]}
// Boxes are normalised (0-1), origin top-left. Exit 0 on success; non-zero on any failure, with a generic message on
// stderr that never quotes the document. Content exit codes (not engine faults): 7 password-protected PDF, 8 text
// running sideways that no quarter turn reads upright. Pages with no text are returned empty; the wrapper skips them. No networking code; local-ocr.js also runs it under a deny-network sandbox.
//
// Build: bash local-ocr/build.sh   (swiftc -O; output local-ocr/bin/intake-vision-ocr, gitignored)
import Foundation
import Vision
import CoreGraphics
import ImageIO
import PDFKit

struct Line: Encodable { let text: String; let confidence: Double; let box: [String: Double] }
struct Page: Encodable { let page: Int; let width: Double; let height: Double; let lines: [Line] }
struct Output: Encodable { let engine = "vision"; let pages: [Page] }

func fail(_ code: Int32, _ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

let maxPages = 200
let renderScale: CGFloat = 300.0 / 72.0

func num(_ l: Line, _ k: String) -> Double { l.box[k] ?? 0 }

/// Run Vision once in a given orientation. Returns the raw observations (boxes normalised, origin top-left, in the
/// upright frame of that orientation) and the page size in that frame.
func observe(_ image: CGImage, _ orientation: CGImagePropertyOrientation) -> (lines: [Line], w: Double, h: Double) {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    let handler = VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:])
    do { try handler.perform([request]) } catch { fail(4, "recognition failed") }
    var lines: [Line] = []
    for obs in request.results ?? [] {
        guard let top = obs.topCandidates(1).first else { continue }
        let b = obs.boundingBox // normalised, origin bottom-left
        lines.append(Line(text: top.string, confidence: Double(top.confidence),
                          box: ["x": Double(b.minX), "y": Double(1 - b.maxY), "w": Double(b.width), "h": Double(b.height)]))
    }
    let swap = orientation.rawValue >= 5 // 5-8 swap width and height
    return (lines, Double(swap ? image.height : image.width), Double(swap ? image.width : image.height))
}

/// Share of multi-character observations whose box is clearly taller than wide on the page: text running sideways.
func verticalShare(_ o: (lines: [Line], w: Double, h: Double)) -> Double {
    let words = o.lines.filter { $0.text.count >= 4 }
    if words.isEmpty { return 0 }
    let v = words.filter { num($0, "h") * o.h > 1.5 * num($0, "w") * o.w }.count
    return Double(v) / Double(words.count)
}

/// Recognise a page. A page whose text runs sideways with no /Rotate or EXIF to say so (a sheet fed sideways, a photo
/// with its EXIF stripped) is re-read turned a quarter each way and the reading with the better text wins; when neither
/// reads upright the page is refused (exit 8) — interleaved vertical lines are never returned as a success.
func recognise(_ image: CGImage, page: Int, orientation: CGImagePropertyOrientation = .up) -> Page {
    var o = observe(image, orientation)
    if verticalShare(o) >= 0.5 {
        let turns: [CGImagePropertyOrientation] = orientation == .up ? [.right, .left] : []
        let tries = turns.map { observe(image, $0) }.filter { verticalShare($0) < 0.5 }
        guard let best = tries.max(by: { a, b in
            a.lines.reduce(0) { $0 + $1.confidence } < b.lines.reduce(0) { $0 + $1.confidence }
        }) else { fail(8, "text runs sideways") }
        o = best
    }
    return Page(page: page, width: o.w, height: o.h, lines: rows(o.lines))
}

/// Reading order, and ROWS. Vision returns each column cell as its own observation ('Account number' and its value far
/// to the right, often in a larger bold font). Two observations share a row when they do not overlap horizontally, the
/// smaller one's vertical centre lies inside the larger one's extent, and their baselines or centres agree to within
/// half the smaller height. A tall observation (a big heading) that would take in two or more observations stacked
/// above one another is ambiguous and stays on its own — it never swallows a block of ordinary lines. Rows are ordered
/// by baseline, so a split label/value pair still reads label first, left to right.
func rows(_ input: [Line]) -> [Line] {
    let lines = input
    let n = lines.count
    func top(_ l: Line) -> Double { num(l, "y") }
    func bottom(_ l: Line) -> Double { num(l, "y") + num(l, "h") }
    func centre(_ l: Line) -> Double { num(l, "y") + num(l, "h") / 2 }
    func xOverlap(_ a: Line, _ b: Line) -> Bool {
        let a0 = num(a, "x"), a1 = a0 + num(a, "w"), b0 = num(b, "x"), b1 = b0 + num(b, "w")
        return !(a1 <= b0 || b1 <= a0)
    }
    func aligned(_ a: Line, _ b: Line) -> Bool {
        guard !xOverlap(a, b) else { return false }
        let (big, small) = num(a, "h") >= num(b, "h") ? (a, b) : (b, a)
        let c = centre(small)
        guard c >= top(big), c <= bottom(big) else { return false }
        let tol = num(small, "h") / 2
        return abs(bottom(a) - bottom(b)) < tol || abs(centre(a) - centre(b)) < tol
    }
    // a tall box beside two or more stacked observations is a heading, not a row member
    var heading = [Bool](repeating: false, count: n)
    for i in 0..<n {
        let beside = (0..<n).filter { j in j != i && num(lines[j], "h") * 1.6 < num(lines[i], "h") && !xOverlap(lines[i], lines[j])
            && centre(lines[j]) >= top(lines[i]) && centre(lines[j]) <= bottom(lines[i]) }
        var stacked = false
        for a in beside { for b in beside where b != a && xOverlap(lines[a], lines[b]) { stacked = true } }
        heading[i] = stacked
    }
    var group = Array(0..<n)
    func find(_ x: Int) -> Int { var x = x; while group[x] != x { x = group[x] }; return x }
    let order = (0..<n).sorted { centre(lines[$0]) < centre(lines[$1]) }
    var members: [Int: [Int]] = [:]
    for i in order {
        // join the first earlier row every member of which is aligned with this observation
        var joined = false
        if !heading[i] {
            for (root, ms) in members.sorted(by: { $0.key < $1.key }) where ms.allSatisfy({ !heading[$0] && aligned(lines[$0], lines[i]) }) {
                members[root]!.append(i); group[i] = root; joined = true; break
            }
        }
        if !joined { members[i] = [i] }
    }
    var out: [(Line, Double, Double)] = members.values.map { ms in
        let r = ms.map { lines[$0] }.sorted { num($0, "x") < num($1, "x") }
        let x0 = r.map { num($0, "x") }.min() ?? 0
        let y0 = r.map { top($0) }.min() ?? 0
        let x1 = r.map { num($0, "x") + num($0, "w") }.max() ?? 0
        let y1 = r.map { bottom($0) }.max() ?? 0
        let minH = r.map { num($0, "h") }.min() ?? 0
        return (Line(text: r.map { $0.text }.joined(separator: "  "), confidence: r.map { $0.confidence }.min() ?? 0,
                     box: ["x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0]), y1, minH)
    }
    out.sort { $0.1 < $1.1 }
    // rows on (nearly) the same baseline read left to right
    var k = 1
    while k < out.count {
        let (a, b) = (out[k - 1], out[k])
        if abs(a.1 - b.1) < min(a.2, b.2) / 2 && num(b.0, "x") < num(a.0, "x") { out.swapAt(k - 1, k); k = max(1, k - 1) } else { k += 1 }
    }
    return out.map { $0.0 }
}

/// Render a PDF page upright: the page's /Rotate is honoured through CGPDFPage's drawing transform, so a landscape
/// scan stored with /Rotate 90 is neither cropped nor sideways.
func renderPDFPage(_ page: PDFPage) -> CGImage? {
    guard let ref = page.pageRef else { return nil }
    let box = ref.getBoxRect(.mediaBox)
    let rot = ((ref.rotationAngle % 360) + 360) % 360
    let pw = (rot == 90 || rot == 270) ? box.height : box.width
    let ph = (rot == 90 || rot == 270) ? box.width : box.height
    let w = Int(pw * renderScale), h = Int(ph * renderScale)
    guard w > 0, h > 0, w < 20000, h < 20000,
          let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { return nil }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.scaleBy(x: renderScale, y: renderScale)
    ctx.concatenate(ref.getDrawingTransform(.mediaBox, rect: CGRect(x: 0, y: 0, width: pw, height: ph), rotate: 0, preserveAspectRatio: true))
    ctx.drawPDFPage(ref)
    return ctx.makeImage()
}

var kind = "pdf"
let args = CommandLine.arguments
if let i = args.firstIndex(of: "--kind"), i + 1 < args.count { kind = args[i + 1] }
if kind != "pdf" && kind != "image" { fail(2, "usage: vision-ocr --kind pdf|image < bytes") }

let data = FileHandle.standardInput.readDataToEndOfFile()
if data.isEmpty { fail(2, "no input") }

var pages: [Page] = []
if kind == "pdf" {
    guard let doc = PDFDocument(data: data) else { fail(3, "not a readable PDF") }
    // An encrypted PDF opens "successfully" but renders blank: refuse it (owner-only passwords leave it unlocked).
    if doc.isLocked && !doc.unlock(withPassword: "") { fail(7, "PDF is password-protected") }
    if doc.pageCount < 1 || doc.pageCount > maxPages { fail(3, "page count out of range") }
    for i in 0..<doc.pageCount {
        autoreleasepool {
            guard let p = doc.page(at: i), let img = renderPDFPage(p) else { fail(3, "page render failed") }
            pages.append(recognise(img, page: i + 1))
        }
    }
} else {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { fail(3, "not a readable image") }
    let count = CGImageSourceGetCount(src)
    if count < 1 || count > maxPages { fail(3, "frame count out of range") }
    for i in 0..<count {
        autoreleasepool {
            guard let img = CGImageSourceCreateImageAtIndex(src, i, nil) else { fail(3, "frame decode failed") }
            let props = CGImageSourceCopyPropertiesAtIndex(src, i, nil) as? [CFString: Any]
            let raw = (props?[kCGImagePropertyOrientation] as? NSNumber)?.uint32Value ?? 1
            pages.append(recognise(img, page: i + 1, orientation: CGImagePropertyOrientation(rawValue: raw) ?? .up))
        }
    }
}

do {
    let json = try JSONEncoder().encode(Output(pages: pages))
    FileHandle.standardOutput.write(json)
} catch {
    fail(5, "encode failed")
}
