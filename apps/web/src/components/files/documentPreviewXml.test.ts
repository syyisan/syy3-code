import { describe, expect, it } from "vite-plus/test";
import { find, parseXml } from "./documentPreviewXml";
import { tryParseXmlFast } from "./xmlDocument";

describe("parseXml", () => {
  it("scopes nested default and prefixed namespaces to their declaring element", () => {
    const root = parseXml(
      '<a xmlns="A" xmlns:p="P"><b><c xmlns="C" xmlns:p="Q"><p:x/></c><p:y/></b><d/></a>',
    );
    const [b, d] = root.children[0]!.children;
    expect(b?.name).toBe("{A}b");
    expect(b?.children[0]?.name).toBe("{C}c");
    expect(b?.children[0]?.children[0]?.name).toBe("{Q}x");
    expect(b?.children[1]?.name).toBe("{P}y");
    expect(d?.name).toBe("{A}d");
  });

  it("handles comments, literal CDATA, EOL normalization, entities, and namespace collisions", () => {
    const doc = parseXml(
      '<?xml version="1.0" encoding="UTF-8"?>\n<a x="1\r\n2\r3\t4">hi<!-- c -->there<![CDATA[<x>&amp;\r\ny]]>a\r\nb\rc</a>',
    );
    const a = doc.children[1]!;
    expect(a.attrs.x).toBe("1\n2\n3\t4");
    expect(a.children.map((node) => node.text)).toEqual(["hithere", "<x>&amp;\ny", "a\nb\nc"]);

    expect(
      parseXml('<a xmlns:p="urn:x" xmlns:q="urn:x" p:k="1" q:k="2"/>').children[0]?.attrs,
    ).toEqual({
      "xmlns:p": "urn:x",
      "xmlns:q": "urn:x",
      "{urn:x}k": "2",
    });
    expect(parseXml('<a x="a & b"/>').children[0]?.attrs.x).toBe("a & b");
  });

  it.each([
    ["declaration terminator inside quoted attr", '<?xml version="?>"?><a/>'],
    ["raw ampersand in text", "<a>a & b</a>"],
    ["raw < in attribute", '<a x="1<2"/>'],
    ["duplicate raw attribute", '<a x="1" x="2"/>'],
    ["reserved prototype tag", "<prototype/>"],
    ["mismatched closing tag", "<a></b>"],
  ])("rejects invalid XML via fallback: %s", (_, xml) => {
    expect(() => parseXml(xml)).toThrowError(expect.objectContaining({ code: "xml-invalid" }));
  });

  it("enforces nesting depth and node limits via fallback", () => {
    expect(() => parseXml(`${"<a>".repeat(100)}x${"</a>".repeat(100)}`)).not.toThrow();
    expect(() => parseXml(`${"<a>".repeat(101)}x${"</a>".repeat(101)}`)).toThrowError(
      expect.objectContaining({ code: "xml-too-deep" }),
    );
    expect(() => parseXml(`<root>${"<a/>".repeat(100_000)}</root>`)).toThrowError(
      expect.objectContaining({ code: "xml-too-much-content" }),
    );
  });
});

describe("parseXml on its fast path", () => {
  // A processing instruction after the root sends the same document through the full parser.
  const full = (xml: string) => {
    const root = parseXml(`${xml}<?end now="1"?>`);
    expect(root.children.at(-1)?.name).toBe("?end");
    return { ...root, children: root.children.slice(0, -1) };
  };

  it.each([
    [
      "OpenDocument",
      `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:x="urn:other">
 <office:body><office:text><text:p text:style-name="P1">A<text:s text:c="3"/>B<text:tab/>&lt;C&gt; &#x65E5;&#26412; &quot;x&quot;</text:p>
 <table:table table:name="表"><table:table-row table:number-rows-repeated="2"><table:table-cell x:odd="1"><text:p> </text:p></table:table-cell></table:table-row></table:table>
 <draw:image xlink:href="Pictures/a%20b.png"/></office:text></office:body>
</office:document-content>`,
    ],
    [
      "XHTML",
      `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ja"><head><title>題&nbsp;名</title></head><body>
<section epub:type="chapter" id="a"><p class='x "y"'>a&nbsp;b &copy;&#8212;&#150;</p><!-- note --><pre><![CDATA[1 < 2 &amp; ]]> tail</pre><br/>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#a"/></svg><math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math></section></body></html>`,
    ],
    [
      "edge characters",
      '<a b=" 1&#10;2 " c="&amp;lt;">\r\n&amp;amp; &#0; &#xD800; &nope;\t<b ></b ></a>',
    ],
  ])("reads %s as the full parser does", (_, xml) => {
    expect(tryParseXmlFast(xml.replace("<!DOCTYPE html>", " "))).not.toBeNull();
    expect(parseXml(xml)).toEqual(full(xml));
  });
});

describe("find", () => {
  it("returns matches in document order, skipping excluded subtrees and not descending into matches", () => {
    const root = parseXml(
      `<root><text:p id="1"><text:p id="nested"/></text:p><skip><text:p id="skipped"/></skip><a><b><p id="2"/></b></a><text:p id="3"/></root>`,
    );
    expect(find(root, "p", "skip").map((node) => node.attrs.id)).toEqual(["1", "2", "3"]);
    expect(find(root, "text:p").map((node) => node.attrs.id)).toEqual(["1", "skipped", "3"]);
  });
});
