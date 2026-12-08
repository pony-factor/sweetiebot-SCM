import AppKit
import CoreGraphics
import ImageIO
import PDFKit
import UniformTypeIdentifiers
import Vision

struct Page: Encodable {
    var number: Int
    var text = ""
    var ocr = ""
    var barcodes: [String] = []
    var image: String?
}

struct Extraction: Encodable {
    var pages: [Page] = []
    var metadata: [String] = []
    var author = false
    var gps = false
    var limited = false
    var incomplete = false
    var visionIncomplete = false
    var nextOffset: Int?
}

let mode = CommandLine.arguments.dropFirst().first ?? ""
let includeImage = CommandLine.arguments.contains("--render")
let pdfTextOnly = CommandLine.arguments.contains("--pdf-text-only")
let offsetIndex = CommandLine.arguments.firstIndex(of: "--offset")
let offset = offsetIndex.flatMap { index in
    index + 1 < CommandLine.arguments.count ? Int(CommandLine.arguments[index + 1]) : nil
} ?? 0
let batchSize = 4
let input = FileHandle.standardInput.readDataToEndOfFile()
let previewSize = 1800
let textLimit = 48_000
var extraction = Extraction()

func bounded(_ value: String) -> String {
    if value.utf16.count > textLimit {
        extraction.limited = true
        return String(value.prefix(textLimit / 2))
    }
    return value
}

func appendMetadata(_ value: Any?) {
    if let text = value as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        let metadata = bounded(text)
        extraction.metadata.append(metadata)
    } else if let items = value as? [String] {
        for item in items.prefix(32) { appendMetadata(item) }
        if items.count > 32 { extraction.limited = true }
    }
}

func hasText(_ value: Any?) -> Bool {
    if let text = value as? String {
        return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    if let names = value as? [String] {
        return names.contains { hasText($0) }
    }
    return false
}

func recognize(_ request: VNRequest, in image: CGImage) -> Bool {
    do {
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        return true
    } catch {
        // Some macOS guests lack the accelerators selected by Vision.
        request.usesCPUOnly = true
        do {
            try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
            return true
        } catch {
            extraction.visionIncomplete = true
            return false
        }
    }
}

func analyze(_ image: CGImage, page: inout Page) {
    let text = VNRecognizeTextRequest()
    text.recognitionLevel = .accurate
    if #available(macOS 13.0, *) { text.automaticallyDetectsLanguage = true }
    let codes = VNDetectBarcodesRequest()
    if recognize(text, in: image) {
        page.ocr = bounded((text.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            .joined(separator: "\n"))
    }
    if recognize(codes, in: image) {
        let results = codes.results ?? []
        if results.count > 20 { extraction.limited = true }
        for code in results.prefix(20) {
            if let payload = code.payloadStringValue {
                page.barcodes.append(bounded(payload))
            } else {
                extraction.incomplete = true
            }
        }
    }
    if includeImage {
        let bytes = NSMutableData()
        if let destination = CGImageDestinationCreateWithData(bytes, UTType.jpeg.identifier as CFString, 1, nil) {
            CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.72] as CFDictionary)
            if CGImageDestinationFinalize(destination), bytes.length <= 1_200_000 {
                page.image = (bytes as Data).base64EncodedString()
            } else {
                extraction.limited = true
            }
        }
    }
}

func rasterize(_ page: CGPDFPage, size: CGSize) -> CGImage? {
    // Draw offscreen so PDF extraction can run without an AppKit graphics session.
    let width = max(1, Int(size.width))
    let height = max(1, Int(size.height))
    let bounds = CGRect(x: 0, y: 0, width: width, height: height)
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                  bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.fill(bounds)
    context.concatenate(page.getDrawingTransform(.cropBox, rect: bounds, rotate: 0, preserveAspectRatio: true))
    context.drawPDFPage(page)
    return context.makeImage()
}

func readImageMetadata(_ properties: [String: Any]) {
    let gps = properties[kCGImagePropertyGPSDictionary as String] as? [String: Any] ?? [:]
    if gps[kCGImagePropertyGPSLatitude as String] != nil && gps[kCGImagePropertyGPSLongitude as String] != nil {
        extraction.gps = true
    }
    let tiff = properties[kCGImagePropertyTIFFDictionary as String] as? [String: Any] ?? [:]
    let iptc = properties[kCGImagePropertyIPTCDictionary as String] as? [String: Any] ?? [:]
    let png = properties[kCGImagePropertyPNGDictionary as String] as? [String: Any] ?? [:]
    let exif = properties[kCGImagePropertyExifDictionary as String] as? [String: Any] ?? [:]
    extraction.author = extraction.author || hasText(tiff[kCGImagePropertyTIFFArtist as String])
        || hasText(iptc[kCGImagePropertyIPTCByline as String]) || hasText(png["Author"])
    for value in [tiff[kCGImagePropertyTIFFImageDescription as String], iptc[kCGImagePropertyIPTCCaptionAbstract as String],
                  iptc[kCGImagePropertyIPTCKeywords as String], png["Description"], png["Comment"],
                  exif[kCGImagePropertyExifUserComment as String]] {
        appendMetadata(value)
    }
}

func readEmbeddedPDFImageMetadata(_ page: CGPDFPage) {
    var dictionary = page.dictionary
    var resources: CGPDFDictionaryRef?
    for _ in 0..<5 {
        guard let current = dictionary else { return }
        if CGPDFDictionaryGetDictionary(current, "Resources", &resources) { break }
        var parent: CGPDFDictionaryRef?
        guard CGPDFDictionaryGetDictionary(current, "Parent", &parent) else { return }
        dictionary = parent
    }
    var remaining = 64
    func examine(_ resources: CGPDFDictionaryRef?, depth: Int) {
        if depth > 4 {
            extraction.limited = true
            return
        }
        var objects: CGPDFDictionaryRef?
        guard let resources, CGPDFDictionaryGetDictionary(resources, "XObject", &objects),
              let objects else { return }
        CGPDFDictionaryApplyBlock(objects, { _, object, _ in
            guard remaining > 0 else {
                extraction.limited = true
                return false
            }
            remaining -= 1
            var stream: CGPDFStreamRef?
            guard CGPDFObjectGetValue(object, .stream, &stream), let stream,
                  let descriptor = CGPDFStreamGetDictionary(stream) else { return true }
            var subtype: UnsafePointer<CChar>?
            guard CGPDFDictionaryGetName(descriptor, "Subtype", &subtype), let subtype else { return true }
            switch String(cString: subtype) {
            case "Form":
                var nested: CGPDFDictionaryRef?
                if CGPDFDictionaryGetDictionary(descriptor, "Resources", &nested) {
                    examine(nested, depth: depth + 1)
                }
            case "Image":
                var filter: UnsafePointer<CChar>?
                var length: CGPDFInteger = 0
                guard CGPDFDictionaryGetName(descriptor, "Filter", &filter), let filter,
                      ["DCTDecode", "JPXDecode"].contains(String(cString: filter)),
                      CGPDFDictionaryGetInteger(descriptor, "Length", &length),
                      length > 0, length <= 4 * 1024 * 1024 else { return true }
                // Read container metadata for native JPEG images. Page rendering handles
                // their visual content and images encoded as raw PDF pixel streams.
                var format = CGPDFDataFormat.raw
                if let data = CGPDFStreamCopyData(stream, &format), format != .raw,
                   let image = CGImageSourceCreateWithData(data, nil),
                   let properties = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [String: Any] {
                    readImageMetadata(properties)
                }
            default:
                break
            }
            return true
        }, nil)
    }
    examine(resources, depth: 0)
}

if mode == "image", let source = CGImageSourceCreateWithData(input as CFData, nil) {
    let frames = CGImageSourceGetCount(source)
    let start = min(max(0, offset), frames)
    let end = start + min(batchSize, frames - start)
    if frames == 0 || start != offset || start == frames { extraction.incomplete = true }
    if end < frames { extraction.nextOffset = end }
    for index in start..<end {
        autoreleasepool {
            if let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [String: Any] {
                readImageMetadata(properties)
                let width = properties[kCGImagePropertyPixelWidth as String] as? NSNumber
                let height = properties[kCGImagePropertyPixelHeight as String] as? NSNumber
                if let width, let height, width.doubleValue * height.doubleValue > 160_000_000 {
                    extraction.limited = true
                    return
                }
            }
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: previewSize,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, index, options as CFDictionary) else {
                extraction.incomplete = true
                return
            }
            var page = Page(number: index + 1)
            analyze(image, page: &page)
            extraction.pages.append(page)
        }
    }
} else if mode == "pdf", let document = PDFDocument(data: input), !document.isLocked {
    let count = document.pageCount
    let start = min(max(0, offset), count)
    let end = start + min(batchSize, count - start)
    if count == 0 || start != offset || start == count { extraction.incomplete = true }
    if end < count { extraction.nextOffset = end }
    if start == 0, let attributes = document.documentAttributes {
        extraction.author = hasText(attributes[PDFDocumentAttribute.authorAttribute])
        for key in [PDFDocumentAttribute.titleAttribute, .subjectAttribute, .keywordsAttribute] {
            appendMetadata(attributes[key])
        }
    }
    for index in start..<end {
        autoreleasepool {
            guard let pdfPage = document.page(at: index) else {
                extraction.incomplete = true
                return
            }
            var page = Page(number: index + 1, text: bounded(pdfPage.string ?? ""))
            if pdfTextOnly {
                extraction.visionIncomplete = true
                extraction.pages.append(page)
                return
            }
            if let pageRef = pdfPage.pageRef { readEmbeddedPDFImageMetadata(pageRef) }
            let bounds = pdfPage.bounds(for: .cropBox)
            if bounds.width.isFinite, bounds.height.isFinite, min(bounds.width, bounds.height) > 0 {
                let longestSide = max(bounds.width, bounds.height)
                let size = CGSize(width: max(1, (bounds.width / longestSide) * CGFloat(previewSize)),
                                  height: max(1, (bounds.height / longestSide) * CGFloat(previewSize)))
                if let pageRef = pdfPage.pageRef, let image = rasterize(pageRef, size: size) {
                    analyze(image, page: &page)
                } else {
                    extraction.incomplete = true
                }
            } else {
                extraction.incomplete = true
            }
            extraction.pages.append(page)
        }
    }
} else {
    extraction.incomplete = true
}

if let encoded = try? JSONEncoder().encode(extraction) {
    FileHandle.standardOutput.write(encoded)
}
