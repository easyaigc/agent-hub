import XCTest
@testable import FilePreviewKit

final class PreviewDocumentTests: XCTestCase {
  func testSpacedChineseDestinationsRemainClickableAcrossInlineContainers() throws {
    let source = """
    # [标题](<资料 目录/子 文档.md>)

    **[加粗链接](<../孙 文档.md#深层目标>)**

    - [列表链接](<100%25/验证 (记录)%23原文.md>)

    [IPv6](https://[2001:db8::1]/report)

    [百分号](<100% 完成.md>)

    | 文件 | 说明 |
    | --- | --- |
    | [表格链接](<资料 目录/子 文档.md>) | 完整 |
    """
    let document = try PreviewDocument.parse(Data(source.utf8))
    XCTAssertEqual(document.source, source)
    let expected = ["标题", "加粗链接", "列表链接"]
    for label in expected {
      let block = try XCTUnwrap(document.blocks.first { $0.text == label })
      XCTAssertEqual(String(block.attributed.characters).trimmingCharacters(in: .whitespacesAndNewlines), label)
      XCTAssertEqual(block.attributed.runs.compactMap(\.link).count, 1)
    }
    let strong = try XCTUnwrap(document.blocks.first { $0.text == "加粗链接" })
    let link = try XCTUnwrap(strong.attributed.runs.compactMap(\.link).first)
    XCTAssertEqual(link.absoluteString.removingPercentEncoding, "../孙 文档.md#深层目标")
    let list = try XCTUnwrap(document.blocks.first { $0.text == "列表链接" })
    XCTAssertEqual(list.attributed.runs.compactMap(\.link).first?.absoluteString.removingPercentEncoding,
      "100%/验证 (记录)#原文.md")
    let table = try XCTUnwrap(document.blocks.first { if case .table = $0.kind { return true }; return false })
    XCTAssertEqual(String(table.attributedRows[1][0].characters), "表格链接")
    XCTAssertEqual(table.attributedRows[1][0].runs.compactMap(\.link).count, 1)
    let ipv6 = try XCTUnwrap(document.blocks.first { $0.text == "IPv6" })
    XCTAssertEqual(ipv6.attributed.runs.compactMap(\.link).first?.absoluteString, "https://[2001:db8::1]/report")
    let percent = try XCTUnwrap(document.blocks.first { $0.text == "百分号" })
    XCTAssertEqual(percent.attributed.runs.compactMap(\.link).first?.absoluteString.removingPercentEncoding, "100% 完成.md")
  }

  func testGFMTableEscapedPipesListsAndDuplicateChineseHeadings() throws {
    let text = "# 工具清单\n\n# 工具清单\n\n| 工具 | 说明 |\n| --- | --- |\n| `browser` | a\\|b |\n\n- [x] 已完成\n- [ ] 待处理\n\n<script>alert(1)</script>\n"
    let value = try PreviewDocument.parse(Data(text.utf8))
    XCTAssertEqual(value.source, text)
    XCTAssertEqual(value.headings.map(\.anchor), ["工具清单", "工具清单-1"])
    let table = try XCTUnwrap(value.blocks.first { if case .table = $0.kind { return true }; return false })
    XCTAssertEqual(table.rows.count, 2)
    XCTAssertEqual(String(table.attributedRows[1][1].characters), "a|b")
    XCTAssertTrue(value.blocks.contains { if case .list("☑") = $0.kind { return true }; return false })
    XCTAssertTrue(value.blocks.contains { if case .html = $0.kind { return $0.text.contains("<script>") }; return false })
  }

  func testCodeCopyKeepsCRLFWhitespaceAndUnclosedFenceEOF() throws {
    for body in ["```swift\r\n  let x = 1  \r\n\r\n```\r\n", "~~~json\n{\"a\":1}\n~~~\n", "```\nno final newline"] {
      let value = try PreviewDocument.parse(Data(body.utf8))
      let code = try XCTUnwrap(value.blocks.first { if case .code = $0.kind { return true }; return false })
      let expected = body.hasPrefix("```swift") ? "  let x = 1  \r\n\r\n" : body.hasPrefix("~~~") ? "{\"a\":1}\n" : "no final newline"
      XCTAssertEqual(code.text, expected)
      XCTAssertEqual(value.source, body)
    }
  }

  func testBoundedReadRejectsOversizeAndBinaryWithoutTruncation() throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    try Data("# 超过读取预算\n".utf8).write(to: file)
    XCTAssertThrowsError(try PreviewDocument.load(file, maximumBytes: 3))
    XCTAssertThrowsError(try PreviewDocument.parse(Data([0, 1, 2])))
    XCTAssertThrowsError(try PreviewDocument.parse(Data([0xFF])))
    let utf16 = try XCTUnwrap("# 中文".data(using: .utf16))
    XCTAssertEqual(try PreviewDocument.parse(utf16).headings.first?.text, "中文")
  }

  func testLongInventoryKeepsEveryRowAndVersionChanges() throws {
    let source = "# Inventory\n\n| Tool | Detail |\n| --- | --- |\n" + (1...191).map { "| tool-\($0) | description \($0) |\n" }.joined()
    let first = try PreviewDocument.parse(Data(source.utf8))
    let table = try XCTUnwrap(first.blocks.first { if case .table = $0.kind { return true }; return false })
    XCTAssertEqual(table.rows.count, 192)
    XCTAssertTrue(table.rows.last?[0].contains("tool-191") == true)
    XCTAssertNotEqual(first.digest, try PreviewDocument.parse(Data((source + "changed").utf8)).digest)
  }

  func testMarkdownAndHtmlImagesExtractedFromPreviewBlocks() throws {
    let source = """
    ![截图](<./shots/first image.png>)

    <img src="/tmp/second shot.webp" alt="第二张" width="400" />
    """
    let document = try PreviewDocument.parse(Data(source.utf8))
    let allImages = document.blocks.flatMap(\.images)
    XCTAssertEqual(allImages.count, 2)
    XCTAssertEqual(allImages[0].label, "截图")
    XCTAssertEqual(allImages[0].destination, "./shots/first image.png")
    XCTAssertEqual(allImages[1].label, "第二张")
    XCTAssertEqual(allImages[1].destination, "/tmp/second shot.webp")
    for block in document.blocks {
      XCTAssertFalse(String(block.attributed.characters).contains("截图"))
      XCTAssertFalse(block.text.contains("<img"))
      XCTAssertFalse(String(block.attributed.characters).contains("<img"))
    }
  }
}
