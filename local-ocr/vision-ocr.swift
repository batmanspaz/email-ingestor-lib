// vision-ocr.swift — local Apple Vision OCR CLI for the #2945 local-first PII pipeline (plan §1a, §4 R1).
//
// Reads ONE document (PDF or image) from stdin, recognises text on this Mac with VNRecognizeTextRequest at
// .accurate with language correction OFF (it "corrects" digits), and writes JSON to stdout:
//   {"engine":"vision","pages":[{"page":1,"width":W,"height":H,"lines":[{"text":..,"confidence":..,"box":{x,y,w,h}}]}]}
// Boxes are normalised (0-1), origin top-left. Exit 0 on success; non-zero on any failure, with a generic message on
// stderr that never quotes the document. No networking code; local-ocr.js also runs it under a deny-network sandbox.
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

func recognise(_ image: CGImage, page: Int, orientation: CGImagePropertyOrientation = .up) -> Page {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    // EXIF orientation: a phone photo is stored sideways; Vision returns boxes in the upright (displayed) frame.
    let handler = VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:])
    do { try handler.perform([request]) } catch { fail(4, "recognition failed") }
    var lines: [Line] = []
    for obs in request.results ?? [] {
        guard let top = obs.topCandidates(1).first else { continue }
        let b = obs.boundingBox // normalised, origin bottom-left
        lines.append(Line(text: top.string, confidence: Double(top.confidence),
                          box: ["x": Double(b.minX), "y": Double(1 - b.maxY), "w": Double(b.width), "h": Double(b.height)]))
    }
    // Reading order, and ROWS: Vision returns each column cell as its own observation ('Account number' and its
    // value far to the right). Two observations share a row only when (a) their heights are alike (a tall heading never
    // absorbs the ordinary lines beside it), (b) their vertical centres sit within half the SMALLER height, and (c) they
    // do not overlap horizontally (stacked text is never one row). Every member of the row must agree, not just the
    // first. A row is joined left to right with two spaces (the column gap the rules layer reads as a cell boundary).
    func num(_ l: Line, _ k: String) -> Double { l.box[k] ?? 0 }
    func sameRow(_ a: Line, _ b: Line) -> Bool {
        let ha = num(a, "h"), hb = num(b, "h")
        guard ha > 0, hb > 0, max(ha, hb) / min(ha, hb) <= 1.6 else { return false }
        let ca = num(a, "y") + ha / 2, cb = num(b, "y") + hb / 2
        guard abs(ca - cb) < min(ha, hb) / 2 else { return false }
        let a0 = num(a, "x"), a1 = a0 + num(a, "w"), b0 = num(b, "x"), b1 = b0 + num(b, "w")
        return a1 <= b0 || b1 <= a0
    }
    lines.sort { (num($0, "y") + num($0, "h") / 2) < (num($1, "y") + num($1, "h") / 2) }
    var rows: [[Line]] = []
    for l in lines {
        if let k = rows.indices.reversed().prefix(4).first(where: { idx in rows[idx].allSatisfy { sameRow($0, l) } }) {
            rows[k].append(l)
        } else {
            rows.append([l])
        }
    }
    rows.sort { ($0.map { num($0, "y") }.min() ?? 0) < ($1.map { num($0, "y") }.min() ?? 0) }
    lines = rows.map { row in
        let r = row.sorted { num($0, "x") < num($1, "x") }
        let x0 = r.map { num($0, "x") }.min() ?? 0
        let y0 = r.map { num($0, "y") }.min() ?? 0
        let x1 = r.map { num($0, "x") + num($0, "w") }.max() ?? 0
        let y1 = r.map { num($0, "y") + num($0, "h") }.max() ?? 0
        return Line(text: r.map { $0.text }.joined(separator: "  "),
                    confidence: r.map { $0.confidence }.min() ?? 0,
                    box: ["x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0])
    }
    let upright = orientation.rawValue >= 5 // 5-8 swap width and height
    return Page(page: page, width: Double(upright ? image.height : image.width),
                height: Double(upright ? image.width : image.height), lines: lines)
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
    if doc.isLocked && !doc.unlock(withPassword: "") { fail(3, "PDF is password-protected") }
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
