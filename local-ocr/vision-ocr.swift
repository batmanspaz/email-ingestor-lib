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

func recognise(_ image: CGImage, page: Int) -> Page {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do { try handler.perform([request]) } catch { fail(4, "recognition failed") }
    var lines: [Line] = []
    for obs in request.results ?? [] {
        guard let top = obs.topCandidates(1).first else { continue }
        let b = obs.boundingBox // normalised, origin bottom-left
        lines.append(Line(text: top.string, confidence: Double(top.confidence),
                          box: ["x": Double(b.minX), "y": Double(1 - b.maxY), "w": Double(b.width), "h": Double(b.height)]))
    }
    // Reading order, and ROWS: Vision returns each column cell as its own observation ('Account number' and its
    // value far to the right). Observations whose vertical centres sit within half a line height of each other are one
    // row, joined left to right with two spaces (the column gap the rules layer reads as a cell boundary).
    lines.sort { ($0.box["y"] ?? 0) < ($1.box["y"] ?? 0) }
    var rows: [[Line]] = []
    for l in lines {
        let cy = (l.box["y"] ?? 0) + (l.box["h"] ?? 0) / 2
        if var last = rows.last, let f = last.first {
            let fy = (f.box["y"] ?? 0) + (f.box["h"] ?? 0) / 2
            if abs(cy - fy) < max(f.box["h"] ?? 0, l.box["h"] ?? 0) / 2 {
                last.append(l)
                rows[rows.count - 1] = last
                continue
            }
        }
        rows.append([l])
    }
    lines = rows.map { row in
        let r = row.sorted { ($0.box["x"] ?? 0) < ($1.box["x"] ?? 0) }
        let x0 = r.map { $0.box["x"] ?? 0 }.min() ?? 0
        let y0 = r.map { $0.box["y"] ?? 0 }.min() ?? 0
        let x1 = r.map { ($0.box["x"] ?? 0) + ($0.box["w"] ?? 0) }.max() ?? 0
        let y1 = r.map { ($0.box["y"] ?? 0) + ($0.box["h"] ?? 0) }.max() ?? 0
        return Line(text: r.map { $0.text }.joined(separator: "  "),
                    confidence: r.map { $0.confidence }.min() ?? 0,
                    box: ["x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0])
    }
    return Page(page: page, width: Double(image.width), height: Double(image.height), lines: lines)
}

func renderPDFPage(_ page: PDFPage) -> CGImage? {
    let bounds = page.bounds(for: .mediaBox)
    let w = Int(bounds.width * renderScale), h = Int(bounds.height * renderScale)
    guard w > 0, h > 0, w < 20000, h < 20000,
          let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { return nil }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.scaleBy(x: renderScale, y: renderScale)
    ctx.translateBy(x: -bounds.minX, y: -bounds.minY)
    page.draw(with: .mediaBox, to: ctx)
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
    if doc.pageCount < 1 || doc.pageCount > maxPages { fail(3, "page count out of range") }
    for i in 0..<doc.pageCount {
        guard let p = doc.page(at: i), let img = renderPDFPage(p) else { fail(3, "page render failed") }
        pages.append(recognise(img, page: i + 1))
    }
} else {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { fail(3, "not a readable image") }
    let count = CGImageSourceGetCount(src)
    if count < 1 || count > maxPages { fail(3, "frame count out of range") }
    for i in 0..<count {
        guard let img = CGImageSourceCreateImageAtIndex(src, i, nil) else { fail(3, "frame decode failed") }
        pages.append(recognise(img, page: i + 1))
    }
}

do {
    let json = try JSONEncoder().encode(Output(pages: pages))
    FileHandle.standardOutput.write(json)
} catch {
    fail(5, "encode failed")
}
