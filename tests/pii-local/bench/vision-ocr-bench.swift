// #2945 L2 BENCH TOOL — not the L3 `local-ocr/vision-ocr.swift` (that one is specified by R1 and built test-first).
// Reads image paths from argv, runs VNRecognizeTextRequest (.accurate, language correction OFF), prints one JSON object
// per image on stdout: {"file": "...", "sec": 0.42, "text": "line\nline"}. On-device only; no networking code.
import Foundation
import Vision
import AppKit

struct Out: Codable { let file: String; let sec: Double; let text: String }

for path in CommandLine.arguments.dropFirst() {
    guard let img = NSImage(contentsOfFile: path),
          let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        FileHandle.standardError.write("unreadable image\n".data(using: .utf8)!)
        exit(3)
    }
    let t0 = Date()
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    req.recognitionLanguages = ["en-US"]
    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    do { try handler.perform([req]) } catch { exit(4) }
    let obs = (req.results ?? []).sorted { a, b in
        let ay = a.boundingBox.midY, by = b.boundingBox.midY
        if abs(ay - by) > 0.008 { return ay > by }   // top to bottom (Vision's origin is bottom-left)
        return a.boundingBox.minX < b.boundingBox.minX
    }
    // Merge observations on the same visual line.
    var lines: [String] = []; var lastY: CGFloat = -1
    for o in obs {
        guard let s = o.topCandidates(1).first?.string else { continue }
        let y = o.boundingBox.midY
        if lastY >= 0 && abs(y - lastY) <= 0.008, !lines.isEmpty { lines[lines.count - 1] += " " + s } else { lines.append(s) }
        lastY = y
    }
    let out = Out(file: path, sec: Date().timeIntervalSince(t0), text: lines.joined(separator: "\n"))
    print(String(data: try! JSONEncoder().encode(out), encoding: .utf8)!)
}
