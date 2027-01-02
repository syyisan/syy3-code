import JSZip from "jszip";
import { describe, expect, it } from "vite-plus/test";

import { parseXml, type XmlNode } from "./documentPreviewXml";
import { epubId, openEpub } from "./epubPreview";

const container = () =>
  new JSZip().file(
    "META-INF/container.xml",
    '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
  );
const oneChapter = () =>
  container().file(
    "book.opf",
    '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
  );

describe("openEpub", () => {
  it("keeps an EPUB stylesheet imported with a media type under a linked stylesheet's media", async () => {
    const archive = oneChapter()
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css" media="screen"/></head><body><p>Text</p></body></html>',
      )
      .file("book.css", '@import url("fonts.css") screen;\nh1{color:blue}')
      .file("fonts.css", '@namespace x "urn:x";x|p{color:red}');
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([
      { css: '@namespace x "urn:x";@media screen{x|p{color:red}}', media: "screen" },
      { css: "\nh1{color:blue}", media: "screen" },
    ]);
  });

  it("reads EPUB chapters whose manifest media type is not lowercase", async () => {
    const archive = container()
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type=" Application/XHTML+XML "/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Chapter text</p></body></html>',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain("Chapter text");
  });

  it("preserves EPUB table column and column group spans", async () => {
    const archive = oneChapter().file(
      "one.xhtml",
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><table><colgroup><col span="2" style="width:100px"/><col style="width:300px"/></colgroup><colgroup span="2"/></table></body></html>',
    );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain(
      '<colgroup><col span="2" style="width:100px"><col style="width:300px"></colgroup><colgroup span="2"></colgroup>',
    );
  });

  it("keeps EPUB table frame and rules", async () => {
    const archive = oneChapter().file(
      "one.xhtml",
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><table border="1" frame="hsides" rules="groups"><tbody><tr><td>a</td></tr></tbody></table></body></html>',
    );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain('<table border="1" frame="hsides" rules="groups">');
  });

  it("renders only the first supported EPUB switch case or its fallback", async () => {
    const math = "http://www.w3.org/1998/Math/MathML";
    const svg = "http://www.w3.org/2000/svg";
    const ops = "http://www.idpf.org/2007/ops";
    const cml = "http://www.xml-cml.org/schema";
    const archive = oneChapter().file(
      "one.xhtml",
      `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="${ops}" xmlns:ops="${ops}"><body>
          <epub:switch>
            <epub:case required-namespace="${math}"><math xmlns="${math}"><mi>x</mi></math></epub:case>
            <epub:case required-namespace="${svg}">skip second match</epub:case>
            <epub:default>skip math fallback</epub:default>
          </epub:switch>
          <ops:switch>
            <ops:case required-namespace="${svg}"><svg xmlns="${svg}"><switch><text>SVG switch</text></switch></svg></ops:case>
            <ops:default>skip SVG fallback</ops:default>
          </ops:switch>
          <epub:switch>
            <epub:case required-namespace="${cml}"><cml xmlns="${cml}">skip CML</cml></epub:case>
            <epub:default><span>CML fallback</span></epub:default>
          </epub:switch>
        </body></html>`,
    );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain(`<math xmlns="${math}"><mi>x</mi></math>`);
    expect(page.html).toContain(
      `<svg xmlns="${svg}"><switch><text>SVG switch</text></switch></svg>`,
    );
    expect(page.html).toContain("<span>CML fallback</span>");
    expect(page.html).not.toContain("skip ");
  });

  it("keeps EPUB ruby readings apart from their base text in titles", async () => {
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">第一章 <ruby>漢字<rt>かんじ</rt></ruby>の話</a></li>
          <li><a href="b.xhtml"><ruby><rb>旧</rb><rb>金</rb><rb>山</rb><rtc>San Francisco</rtc></ruby></a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第二章 <ruby><rb>東京</rb><rtc><rt>とうきょう</rt></rtc></ruby>と<ruby>京都<rp>(</rp><rt>きょうと</rt><rp>)</rp><rtc>Kyoto</rtc></ruby></h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "第一章 漢字(かんじ)の話" },
      { index: 1, title: "旧金山(San Francisco)" },
    ]);
    expect((await book.page(1)).title).toBe("第二章 東京(とうきょう)と京都(きょうと)(Kyoto)");
  });

  it("keeps the spaces Inkscape preserves on SVG text in EPUB pages", async () => {
    // Inkscape marks each text element, not the drawing, with xml:space="preserve".
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "a.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 20"><text xml:space="preserve" x="0" y="15"><tspan x="0" y="15">Total:    42</tspan></text></svg></body></html>`,
      );
    const book = await openEpub(archive);
    expect((await book.page(0)).html).toContain(
      '<text x="0" y="15" xml:space="preserve"><tspan x="0" y="15">Total:    42</tspan></text>',
    );
  });

  it("names an EPUB chapter from the alt text of an image heading", async () => {
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
          <item id="img" href="prologue.png" media-type="image/png"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">One</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First.</p></body></html>")
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><title></title></head><body>
          <h1><img src="prologue.png" alt="Prologue"/></h1><p>It began at night.</p>
        </body></html>`,
      );
    const book = await openEpub(archive);
    // The chapter picker reads these three in order: the chapter's contents title, the page title
    // of the open chapter, then "Chapter N". The second chapter is missing from the contents.
    expect(book.contents).toEqual([{ index: 0, title: "One" }]);
    expect(book.chapters[1]?.title).toBeUndefined();
    expect((await book.page(1)).title).toBe("Prologue");
  });

  it("keeps a line break in an EPUB contents label as a space", async () => {
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Chapter One<br/>The Beginning</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First.</p></body></html>")
      .file("b.xhtml", "<html><body><h1>Chapter Two<br/>The Storm</h1></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Chapter One The Beginning" }]);
    expect(book.chapters[0]?.title).toBe("Chapter One The Beginning");
    expect((await book.page(1)).title).toBe("Chapter Two The Storm");
  });

  it("cuts long EPUB titles before a flag or joined emoji that crosses the limit", async () => {
    const flagged = `${"a".repeat(118)}🇯🇵 tail`;
    const family = `${"b".repeat(117)}👨‍👩‍👧 tail`;
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">${flagged}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First.</p></body></html>")
      .file("b.xhtml", `<html><body><h1>${family}</h1></body></html>`);
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "a".repeat(118) }]);
    expect((await book.page(1)).title).toBe("b".repeat(117));
  });

  it("applies an EPUB stylesheet imported with a supports() condition", async () => {
    const archive = oneChapter()
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file("book.css", '@import "grid.css" supports(display: grid) screen;')
      .file("grid.css", '@import "print.css" supports(not (display: flex)) print;p{display:grid}')
      .file("print.css", "p{color:black}");
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([
      {
        css: "@supports (display: grid){@supports (not (display: flex)){@media print{p{color:black}}}}",
        media: "screen",
      },
      { css: "@supports (display: grid){p{display:grid}}", media: "screen" },
    ]);
  });

  it("loads an EPUB stylesheet imported without a space or behind a comment", async () => {
    const archive = oneChapter()
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file("book.css", `@import"a.css";@import'b.css';@import/* c */url(c.css);h1{color:blue}`)
      .file("a.css", "p{color:red}")
      .file("b.css", "p{margin:0}")
      .file("c.css", "p{padding:0}");
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles?.map((style) => style.css)).toEqual([
      "p{color:red}",
      "p{margin:0}",
      "p{padding:0}",
      "h1{color:blue}",
    ]);
  });

  it("applies an EPUB stylesheet imported into a cascade layer", async () => {
    const archive = oneChapter()
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file(
        "book.css",
        '@layer grid, base;\n@import "base.css" layer(base);\n@import "grid.css" layer supports(display: grid) screen;\n@import url("base.css")layer(base)screen;\n@import "base.css" layer(grid)supports(display: grid);\n@import "base.css" layer(wide)(min-width: 1px);',
      )
      .file("base.css", "p{color:navy}")
      .file("grid.css", '@layer/* ; { */cell;@import "cell.css" print;p{display:grid}')
      .file("cell.css", "p{margin:0}");
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([
      { css: "@layer grid, base;", media: "" },
      { css: "@layer base{p{color:navy}}", media: "" },
      {
        css: "@supports (display: grid){@layer --t3-epub-anonymous-0{@layer/* ; { */cell;}}",
        media: "screen",
      },
      {
        css: "@supports (display: grid){@layer --t3-epub-anonymous-0{@media print{p{margin:0}}}}",
        media: "screen",
      },
      {
        css: "@supports (display: grid){@layer --t3-epub-anonymous-0{p{display:grid}}}",
        media: "screen",
      },
      { css: "@layer base{p{color:navy}}", media: "screen" },
      { css: "@supports (display: grid){@layer grid{p{color:navy}}}", media: "" },
      { css: "@layer wide{p{color:navy}}", media: "(min-width: 1px)" },
    ]);
  });

  it("reads EPUB stylesheets with many comments before a malformed @namespace without backtracking", async () => {
    const css = `@namespace x "urn:x";${"/* a */ ".repeat(3000)}@namespace`;
    const archive = oneChapter()
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file("book.css", css);
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([{ css: `${css};`, media: "" }]);
  });

  it("reads EPUB chapters in spine order and removes active and remote content", async () => {
    const reversedList = '<ol reversed="reversed"><li>First</li><li>Second</li><li>Third</li></ol>';
    const metadata = Buffer.alloc(65_537);
    metadata.set([0xff, 0xe2, 0xff, 0xff]);
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      ...Array.from({ length: 5 }, () => metadata),
      Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 35, 0, 33]),
    ]);
    const archive = new JSZip()
      .file("Book/logo.jpg", jpeg)
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="Book/book.opf"/></rootfiles></container>',
      )
      .file(
        "Book/book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/><item id=" b " href="two&amp;&#x26;&#38;.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref=" b "/><itemref idref=" a "/></spine></package>',
      )
      .file(
        "Book/one.xhtml",
        `<html><head><title>${"a".repeat(119)}🚀</title></head><body><h1>First chapter</h1>${reversedList}<img src="cover.png" alt="Cover"/><img src="logo.jpg" alt="Logo"/><img src="https://example.com/tracker.png"/><script>alert(1)</script><style>@import "https://example.com/style.css";</style></body></html>`,
      )
      .file(
        "Book/two&&&.xhtml",
        '<?xml-stylesheet href="a<b.css"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd"><html><head><title>Second</title></head><body><h1>Second chapter</h1><p>A&nbsp;B &copy; &mdash; &NotEqualTilde; &amp;lt;</p><p>Run <tt>make install</tt> with <acronym title="GNU Compiler Collection">GCC</acronym>.</p><center><p>Archive <strike>draft</strike> edition</p></center><pre><![CDATA[Use &amp; and &lt; literally]]></pre><pre><![CDATA[<!DOCTYPE html><!ENTITY author "Ada">]]></pre><!-- <!ENTITY note "x"> --><img src="cover.png" alt="&lt; &copy; &NotEqualTilde;"/></body></html>',
      )
      .file(
        "Book/cover.png",
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
    const book = await openEpub(archive);
    const first = await book.page(0);
    const second = await book.page(1);
    expect([first.title, second.title]).toEqual(["Second", "a".repeat(119)]);
    expect(first.html).toContain("A\u00a0B © — ≂̸ &amp;lt;");
    expect(first.html).toContain(
      '<p>Run <tt>make install</tt> with <acronym title="GNU Compiler Collection">GCC</acronym>.</p>',
    );
    expect(first.html).toContain("<center><p>Archive <strike>draft</strike> edition</p></center>");
    expect(first.html).toContain("<pre>Use &amp;amp; and &amp;lt; literally</pre>");
    expect(first.html).toContain(
      "<pre>&lt;!DOCTYPE html&gt;&lt;!ENTITY author &quot;Ada&quot;&gt;</pre>",
    );
    expect(first.html).toContain('alt="&lt; © ≂̸"');
    expect(second.html).toContain(reversedList);
    expect(second.html).toContain(`src="${second.assets[0]}"`);
    expect(second.html).toContain(`alt="Logo" src="${second.assets[1]}"`);
    const image = await fetch(second.assets[0]!);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    for (const url of [...first.assets, ...second.assets]) URL.revokeObjectURL(url);
    expect(second.html).not.toMatch(/https:|script|alert/);
  });

  it("follows a padded contents link to its chapter when the padded file is not in the spine", async () => {
    const book = await openEpub(
      container()
        .file(
          "book.opf",
          `<package><manifest>
            <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
            <item id="a" href="one.xhtml" media-type="application/xhtml+xml"/>
          </manifest><spine toc="ncx"><itemref idref="a"/></spine></package>`,
        )
        .file(
          "toc.ncx",
          `<ncx><navMap><navPoint><navLabel><text>One</text></navLabel><content src="one.xhtml&#160;#start"/></navPoint></navMap></ncx>`,
        )
        .file("one.xhtml", "<html><body><p id='start'>One</p></body></html>")
        .file("one.xhtml\u00a0", "<html><body><p>Copy</p></body></html>"),
    );
    expect(book.contents).toEqual([expect.objectContaining({ index: 0, anchor: "start" })]);
  });

  it("lists the contents of an NCX and marks the chapters outside the reading order", async () => {
    const book = await openEpub(
      container()
        .file(
          "book.opf",
          `<package><manifest>
            <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
            <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
            <item id="a" href="one.xhtml" media-type="application/xhtml+xml"/>
          </manifest><spine toc="ncx" page-progression-direction="rtl"><itemref idref="cover" linear="no"/><itemref idref="a"/></spine></package>`,
        )
        .file(
          "toc.ncx",
          `<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>
            <navPoint><navLabel><text>第一章</text></navLabel><content src="one.xhtml"/>
              <navPoint><navLabel><text>第一節</text></navLabel><content src="one.xhtml#s1"/></navPoint>
            </navPoint>
            <navPoint><navLabel><text>Elsewhere</text></navLabel><content src="missing.xhtml"/></navPoint>
          </navMap></ncx>`,
        )
        .file("cover.xhtml", "<html><body><p>Cover</p></body></html>")
        .file("one.xhtml", '<html><body><h1 id="s1">One</h1></body></html>'),
    );
    expect(book.contents).toEqual([
      { index: 1, title: "第一章" },
      { index: 1, anchor: "s1", title: "第一節" },
    ]);
    expect(book).toMatchObject({
      first: 1,
      rtl: true,
      chapters: [
        { title: undefined, linear: false },
        { title: "第一章", linear: true },
      ],
    });
  });

  it("resolves shared EPUB spine fallbacks and skips unreadable optional navigation", async () => {
    const book = await openEpub(
      container()
        .file(
          "book.opf",
          `<package><manifest>
            <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
            <item id="cover" fallback="shared"/>
            <item id="chapter" fallback="shared"/>
            <item id="shared" fallback="text"/>
            <item id="text" href="text.xhtml" media-type="application/xhtml+xml"/>
            <item id="cycle-a" fallback="cycle-b"/>
            <item id="cycle-b" fallback="cycle-a"/>
          </manifest><spine toc="ncx">
            <itemref idref="cover" linear="no"/><itemref idref="cycle-a"/>
            <itemref idref="cycle-b"/><itemref idref="chapter"/>
          </spine></package>`,
        )
        .file("toc.ncx", '<?xml version="1.0" encoding="unknown-encoding"?><ncx/>')
        .file("text.xhtml", "<html><body><h1>Readable chapter</h1></body></html>"),
    );
    expect(book.contents).toEqual([]);
    expect(book.first).toBe(1);
    expect(book.chapters.map(({ linear }) => linear)).toEqual([false, true]);
    expect((await book.page(1)).title).toBe("Readable chapter");
  });

  it("links to anchors, other chapters and web pages without a followable address", async () => {
    const book = await openEpub(
      container()
        .file(
          "book.opf",
          `<package><manifest>
            <item id="a" href="one.xhtml" media-type="application/xhtml+xml"/>
            <item id="b" href="two.txt" media-type="text/plain" fallback="c"/>
            <item id="c" href="two.xhtml" media-type="application/xhtml+xml"/>
          </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
        )
        .file(
          "one.xhtml",
          '<html><body><a href="#note">same</a><a href="?x=1#note">query</a><a href="two.txt#p">next</a><a href="https://example.com/">web</a><a href="javascript:alert(1)">script</a><a href="file:///etc/passwd">file</a><a href="//example.com/x">relative</a></body></html>',
        )
        .file("two.txt", "Two")
        .file("two.xhtml", "<html><body><p>Two</p></body></html>"),
    );
    expect((await book.page(0)).html).toBe(
      '<a href="#" data-epub-index="0" data-epub-anchor="note">same</a>' +
        '<a href="#" data-epub-index="0" data-epub-anchor="note">query</a>' +
        '<a href="#" data-epub-index="1" data-epub-anchor="p">next</a>' +
        '<a href="#" data-epub-external="https://example.com/">web</a>' +
        "<a>script</a><a>file</a><a>relative</a>",
    );
    expect((await book.page(1)).html).toBe("<p>Two</p>");
  });

  it("drops scripts, handlers, frames, animations and remote addresses from chapters, SVG and CSS", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">
      <script>alert(1)</script><foreignObject><p>html</p></foreignObject>
      <a xlink:href="javascript:alert(1)"><text>link</text></a>
      <image href="https://example.com/a.png"/><use href="https://example.com/a.svg#x"/>
      <rect id="r" fill="url(https://example.com/a.svg#p)"><animate attributeName="href" to="javascript:alert(1)"/><set attributeName="onclick" to="alert(1)"/></rect>
    </svg>`;
    const archive = oneChapter()
      .file(
        "one.xhtml",
        `<html onclick="alert(1)"><head><meta http-equiv="refresh" content="0;url=https://example.com/"/><base href="https://example.com/"/>
          <style>@import "https://example.com/a.css"; p{background:url(https://example.com/a.png)} q{content:"&lt;/style>&lt;script>alert(1)&lt;/script>"}</style>
        </head><body onload="alert(1)" style="background:url('//example.com/b.png')">
          <iframe src="https://example.com/"/><embed src="x"/><object data="https://example.com/x">fallback</object>
          <form action="https://example.com/"><input type="text" onfocus="alert(1)" autofocus="autofocus" formaction="https://example.com/"/></form>
          <p title='">&lt;script>alert(1)&lt;/script>'>text</p><img src="pic.svg" alt="pic"/>${svg}
        </body></html>`,
      )
      .file("pic.svg", svg);
    const page = await (await openEpub(archive)).page(0);
    const [picture] = page.assets;
    const source = await (await fetch(picture!)).text();
    for (const url of page.assets) URL.revokeObjectURL(url);
    const css = (page.styles ?? []).map((style) => style.css).join("\n");
    const markup = [page.html, page.htmlAttrs, page.bodyAttrs, source].join("\n");
    const everything = `${css}\n${markup}`;
    expect(css).not.toMatch(/<\/style/i);
    expect(markup).not.toMatch(
      /<script|\son\w+=|javascript:|<iframe|<embed|<foreignObject|<animate|<set|<meta|<base|action=|autofocus/i,
    );
    expect(everything.match(/https?:\/\/(?!www\.w3\.org|www\.idpf\.org)[^"]*/g)).toBeNull();
    expect(everything).not.toContain("//example.com");
    expect(page.html).toContain('title="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    expect(page.html).toContain('<input type="text" disabled>');
    expect(page.html).toContain("fallback");
  });

  it("limits one chapter's markup without failing the other chapters", async () => {
    const book = await openEpub(
      container()
        .file(
          "book.opf",
          `<package><manifest><item id="a" href="big.xhtml" media-type="application/xhtml+xml"/><item id="b" href="one.xhtml" media-type="application/xhtml+xml"/></manifest>
          <spine><itemref idref="a"/>${'<itemref idref="b"/>'.repeat(499)}</spine></package>`,
        )
        .file(
          "big.xhtml",
          `<html><body><p title='${'"'.repeat(3 * 1024 * 1024)}'>Long</p></body></html>`,
        )
        .file("one.xhtml", "<html><body><p>Readable</p></body></html>"),
    );
    await expect(book.page(0)).rejects.toMatchObject({ code: "rendered-too-large" });
    expect((await book.page(499)).html).toBe("<p>Readable</p>");
    await expect(
      openEpub(
        container()
          .file(
            "book.opf",
            `<package><manifest><item id="b" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine>${'<itemref idref="b"/>'.repeat(501)}</spine></package>`,
          )
          .file("one.xhtml", "<html/>"),
      ),
    ).rejects.toMatchObject({ code: "epub-chapter-count" });
  });

  it("leaves out nested SVG copies that would multiply into billions of elements", async () => {
    const svg = (levels: number) =>
      `<svg xmlns="http://www.w3.org/2000/svg"><g id="l0"><rect width="1" height="1"/></g>${Array.from(
        { length: levels },
        (_, i) => `<g id="l${i + 1}">${`<use href="#l${i}"/>`.repeat(10)}</g>`,
      ).join("")}</svg>`;
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest><item id="a" href="few.xhtml" media-type="application/xhtml+xml"/><item id="b" href="many.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file("few.xhtml", `<html><body>${svg(2)}<img src="many.svg" alt=""/></body></html>`)
      .file("many.svg", svg(9));
    const book = await openEpub(archive);
    const few = await book.page(0);
    expect(few.html).toContain('<use href="#l1">');
    expect(drawn(await (await fetch(few.assets[0]!)).text())).toBeLessThan(110_000);
    for (const url of few.assets) URL.revokeObjectURL(url);
    expect(drawn((await book.page(1)).html)).toBeLessThan(110_000);
  });

  // Counts what a browser would draw for the drawings in some markup, following every reference.
  function drawn(markup: string) {
    let total = 0;
    for (const [drawing] of markup.matchAll(/<svg[\s\S]*?<\/svg>/g)) {
      const root = parseXml(drawing.replace(/\r\n?/g, "\n"));
      type Paint = Record<string, string | undefined>;
      const ids = new Map<string, { node: XmlNode; around: Paint }>();
      const references = (node: XmlNode) =>
        Object.entries(node.attrs).flatMap(([name, value]) =>
          Array.from(`${name}:${value}`.matchAll(/([\w-]+):(?:url\()?#([^)"]+)/g), (match) => ({
            name: match[1]!,
            id: decodeURIComponent(match[2]!),
          })),
        );
      const inherits = /^(?:fill|stroke|marker.*)$/;
      const paint = (node: XmlNode, around: Paint) => {
        const own: Paint = { ...around };
        for (const { name, id } of references(node)) if (inherits.test(name)) own[name] = id;
        return own;
      };
      const index = (node: XmlNode, around: Paint) => {
        if (node.attrs.id !== undefined) ids.set(node.attrs.id, { node, around });
        const own = paint(node, around);
        for (const child of node.children) index(child, own);
      };
      index(root, {});
      // `use` hands its paint on; anything else is painted as the place it stands in says.
      const count = (node: XmlNode, around: Paint, hidden = true) => {
        if (total > 1_000_000) return;
        const tag = node.name.replace(/^.*:/, "");
        if (hidden && /^(?:pattern|marker|mask|clipPath|symbol)$/.test(tag)) return;
        total++;
        const own = paint(node, around);
        for (const child of node.children) count(child, own);
        for (const { name, id } of references(node)) {
          const target = inherits.test(name) ? undefined : ids.get(id);
          if (target) count(target.node, name === "href" ? own : target.around, false);
        }
        if (tag !== "path") return;
        const vertices = node.attrs.d?.match(/[a-z]/gi)?.length ?? 0;
        for (const [name, id] of Object.entries(own)) {
          const target = ids.get(id!);
          if (!target) continue;
          const times = name.startsWith("marker") ? vertices : 1;
          for (let i = 0; i < times; i++) count(target.node, target.around, false);
        }
      };
      count(root, {});
    }
    return total;
  }
  const svg = (content: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${content}</svg>`;
  const drawings = '<linearGradient id="rg"/><clipPath id="c"/><mask id="m"/>';
  const levels = (count: number, level: (previous: string, id: string) => string) =>
    Array.from({ length: count }, (_, i) => level(`l${i}`, `l${i + 1}`)).join("");
  const shape = '<path d="M0 0h1h1h1h1h1h1h1h1h1h1"/>';
  const uses = (href: string) => `<use href="${href}"/>`.repeat(10);
  async function chapter(body: string, files: Record<string, string> = {}, head = "") {
    const archive = oneChapter().file(
      "one.xhtml",
      `<html><head>${head}</head><body>${body}</body></html>`,
    );
    for (const [name, content] of Object.entries(files)) archive.file(name, content);
    const page = await (await openEpub(archive)).page(0);
    for (const url of page.assets) URL.revokeObjectURL(url);
    return page;
  }

  it.each<[string, string]>([
    [
      "percent-encoded references",
      `<g id="l0">${shape}</g>${levels(8, (from, to) => `<g id="${to}">${uses(`#%6c${from.slice(1)}`)}</g>`)}`,
    ],
    [
      "references with a line break",
      `<g id="l0">${shape}</g>${levels(8, (from, to) => `<g id="${to}">${uses(`#l&#10;${from.slice(1)}`)}</g>`)}`,
    ],
    ["malformed references", `<g id="l0\ufffd">${shape}</g>${uses("#l0%ff")}`],
    [
      "IDs repeated on elements the page leaves out",
      `${levels(9, (from) => `<script id="${from}"/><unknown id="${from}"/>`)}<g id="l0">${shape}</g>${levels(8, (from, to) => `<g id="${to}">${uses(`#${from}`)}</g>`)}`,
    ],
    [
      "nested markers",
      `<marker id="l0">${shape}</marker>${levels(8, (from, to) => `<marker id="${to}"><path d="M0 0h1h1h1h1h1h1h1h1h1h1" marker-mid="url(#${from})"/></marker>`)}<path d="M0 0h1h1" marker-mid="url(#l8)"/>`,
    ],
    [
      "markers a group passes on",
      `<marker id="l0">${shape}</marker>${levels(8, (from, to) => `<marker id="${to}"><g style="marker:URL('#${from}')">${shape}</g></marker>`)}<path d="M0 0h1h1" marker-mid="url(#l8)"/>`,
    ],
    ...["mask", "clip-path", "fill"].map((property): [string, string] => {
      const tag = { mask: "mask", "clip-path": "clipPath", fill: "pattern" }[property]!;
      return [
        `nested ${tag} references`,
        `<${tag} id="l0">${shape}</${tag}>${levels(8, (from, to) => `<${tag} id="${to}">${`<path d="M0 0h1" ${property}="u\\72l(#${from})"/>`.repeat(10)}</${tag}>`)}<path d="M0 0h1" ${property}="url(#l8)"/>`,
      ];
    }),
    [
      "marker rules in a style sheet",
      `<style>${levels(8, (from, to) => `.${to} path{marker-mid:url(#${from})} .p${to}{marker-mid:url(#${from})}`)}</style><marker id="l0">${shape}</marker>${levels(8, (_, to) => `<marker id="${to}"><path class="p${to}" d="M0 0h1h1h1h1h1h1h1h1h1h1"/></marker>`)}<path d="M0 0h1h1" marker-mid="url(#l8)"/>`,
    ],
    [
      "elements of another namespace",
      `<g xmlns:x="http://foo/"><g id="l0">${shape}</g>${levels(8, (from, to) => `<x:g id="${to}">${`<x:use href="#${from}"/>`.repeat(10)}</x:g>`)}</g>`,
    ],
    [
      "line breaks the HTML parser changes",
      `<g id="l0&#13;">${shape}</g>${levels(8, (from, to) => `<g id="${to}&#13;">${uses(`#${from}%0A`)}</g>`)}`,
    ],
    ...["mask", "style"].map((name): [string, string] => [
      `unclosed references in ${name}`,
      `<mask id="l0">${shape}</mask>${levels(8, (from, to) => `<mask id="${to}">${`<path d="M0 0h1" ${name}="${name === "style" ? "mask:" : ""}url(#${from}"/>`.repeat(10)}</mask>`)}<path d="M0 0h1" mask="url(#l8"/>`,
    ]),
    [
      "custom properties",
      `<g style="${levels(9, (from) => `--${from}:url(#${from});`)}"><mask id="l0">${shape}</mask>${levels(8, (from, to) => `<mask id="${to}">${`<path d="M0 0h1" style="mask:var(--${from})"/>`.repeat(10)}</mask>`)}<path d="M0 0h1" style="mask:var(--l8)"/></g>`,
    ],
    [
      "strings cut by a line break",
      `<style>${levels(8, (from, to) => `.x{content:"\n} .p${to}{mask:url(#${from})} .y{content:"\n}`)}</style><mask id="l0">${shape}</mask>${levels(8, (_, to) => `<mask id="${to}">${`<path class="p${to}" d="M0 0h1"/>`.repeat(10)}</mask>`)}<path d="M0 0h1" mask="url(#l8)"/>`,
    ],
    [
      "paint that definitions inherit from around them",
      `<pattern id="l0" width="1" height="1">${shape.repeat(10)}</pattern>${levels(9, (from, to) => `<g fill="url(#${from})"><pattern id="${to}" width="1" height="1">${shape.repeat(10)}</pattern></g>`)}<path d="M0 0h1" fill="url(#l9)"/>`,
    ],
    [
      "markers that definitions inherit from the page",
      `<g style="marker:url(#l0)"><g><marker id="l0">${shape}</marker>${levels(9, (from, to) => `<g marker-mid="url(#${from})"><mask id="m${to}"/><marker id="${to}">${shape}</marker></g>`)}</g></g><path d="M0 0h1h1" marker-mid="url(#l9)"/>`,
    ],
    [
      "shapes given in styles",
      `<style>.a{d:\\70 ath("M0 0${"h1".repeat(50_000)}")}</style><marker id="m">${shape.repeat(50)}</marker><path class="a" d="M0 0h1" marker-mid="url(#m)"/><path style="d:path('M0 0${"h1".repeat(50_000)}')" d="M0 0h1" marker-mid="url(#m)"/>`,
    ],
  ])("bounds SVG copies hidden behind %s", async (_, content) => {
    const inline = await chapter(svg(content));
    const css = inline.styles?.map((style) => style.css).join("") ?? "";
    const archive = oneChapter()
      .file("one.xhtml", '<html><body><img src="a.svg" alt="a"/></body></html>')
      .file("a.svg", svg(content));
    const page = await (await openEpub(archive)).page(0);
    const image = await (await fetch(page.assets[0]!)).text();
    for (const url of page.assets) URL.revokeObjectURL(url);
    for (const markup of [inline.html, image]) {
      expect(markup).toContain("<path");
      expect(drawn(markup)).toBeLessThan(110_000);
      expect(markup).not.toMatch(/--l0:|["; ]d:|72l|url\(#[^)]*"/);
      // An ID or a reference with anything else in it could mean something different to a browser.
      const ids = Array.from(markup.matchAll(/\sid="([^"]*)"/g), ([, id]) => id!);
      for (const id of ids) expect(id).toMatch(/^[\w-]+$/);
      for (const [, id] of markup.matchAll(/(?:url\(|href=")#([^)"]+)/g)) expect(ids).toContain(id);
    }
    expect(`${css}${/<style[\s\S]*<\/style>/.exec(image)?.[0] ?? ""}`).not.toMatch(/url\(#|ath\(/);
  });

  it("lets definitions inherit gradients but no other drawings", async () => {
    const definitions = ["pattern", "marker", "mask", "clipPath"];
    const { html } = await chapter(
      svg(
        `<linearGradient id="g"/><pattern id="p"/><marker id="m"/>${definitions
          .map(
            (tag) =>
              `<g class="${tag}" fill="url(#p)" stroke="url(#g)" marker-end="url(#m)"><g fill="url(#p)"><${tag} id="in-${tag}"/></g></g>`,
          )
          .join("")}<g fill="url(#p)" marker-end="url(#m)"><path d="M0 0h1"/></g>`,
      ),
    );
    for (const tag of definitions)
      expect(html).toContain(
        `<g class="${tag}" fill="none" stroke="url(#g)"><g fill="none"><${tag} id="in-${tag}">`,
      );
    expect(html).toContain('<g fill="url(#p)" marker-end="url(#m)"><path');
  });

  it.each<[string, string, string]>([
    ["svg .a{fill:url(#rg)}", '<rect class="a"/>', "fill:url(#rg)"],
    ["@media screen{.a{fill:url(#rg)}}", '<rect class="a"/>', "fill:url(#rg)"],
    ["@media all{ @media only screen {.a{fill:url(#rg)}}}", '<rect class="a"/>', "fill:url(#rg)"],
    ["g > .a{clip-path:url(#c)}", '<g><rect class="a"/></g>', "clip-path:url(#c)"],
    [".f rect.a{mask:url(#m)}", '<g class="f"><g><rect class="b a"/></g></g>', "mask:url(#m)"],
    ["rect#x.a.b{fill:url(#rg)}", '<rect id="x" class="b a"/>', "fill:url(#rg)"],
    ["circle ~ g + rect{fill:url(#rg)}", "<circle/><path/><g/><rect/>", "fill:url(#rg)"],
    [".a{fill:url(#rg)} rect{fill:red}", '<rect class="a"/>', "fill:url(#rg)"],
    ["rect{fill:url(#rg)!important} .a{fill:red}", '<rect class="a"/>', "fill:url(#rg)!important"],
    [
      "rect{fill:url(#rg)!important}",
      '<rect style="fill:red"/>',
      "fill:red;fill:url(#rg)!important",
    ],
    [".a{fill:url(#rg)} @layer x{#x{fill:red}}", '<rect id="x" class="a"/>', "fill:url(#rg)"],
  ])("applies the drawing in %s to the element", async (css, content, style) => {
    const page = await chapter(svg(drawings + content), {}, `<style>${css}</style>`);
    expect(/<rect[^>]* style="([^"]*)"/.exec(page.html)?.[1]).toBe(style);
    expect(page.styles?.map((sheet) => sheet.css).join("")).not.toContain("url(");
  });

  it.each<[string, string]>([
    ["svg > .a{fill:url(#rg)}", '<g><rect class="a"/></g>'],
    [".f + .a{fill:url(#rg)}", '<g class="f"/><path/><rect class="a"/>'],
    ["#x{fill:red} .a{fill:url(#rg)}", '<rect id="x" class="a"/>'],
    [".a{fill:red!important} .a{fill:url(#rg)}", '<rect class="a"/>'],
    ["rect{fill:url(#rg)}", '<rect style="fill:red"/>'],
    ["@layer x{#x{fill:url(#rg)}} .a{fill:red}", '<rect id="x" class="a"/>'],
    ["@media print{.a{fill:url(#rg)}}", '<rect class="a"/>'],
  ])("leaves the element alone when %s does not win", async (css, content) => {
    const { html } = await chapter(svg(drawings + content), {}, `<style>${css}</style>`);
    expect(html).toContain("<rect");
    expect(html).not.toContain("url(");
  });

  it("shows no black shape for a drawing it cannot give to an element", async () => {
    const { html, styles } = await chapter(
      svg(`${drawings}<rect class="a" fill="url(#missing)" style="stroke:url(#c)"/>`),
      {},
      `<style>.a:first-child{fill:url(#rg)}.a:hover{stroke:url(#rg) red}
        @media (min-width:1px){.a{fill:url(#rg)!important}}</style>`,
    );
    const css = styles?.map((sheet) => sheet.css).join("") ?? "";
    expect(css).toContain(".a:first-child{fill:none}");
    expect(css).toContain(".a:hover{stroke:red}");
    expect(css).toContain("@media (min-width:1px){.a{fill:none!important}}");
    expect(html).toMatch(/ fill="none" style="(?:stroke:none;?)+"/);
  });

  it("matches selectors in a bounded number of steps", async () => {
    const css = Array.from(
      { length: 4_000 },
      (_, i) => `${"g ".repeat(30)}.x${i} rect{fill:url(#rg)}`,
    ).join("");
    const { styles } = await chapter(
      svg(`${"<g>".repeat(60)}${"<rect/>".repeat(4_000)}${"</g>".repeat(60)}`),
      {},
      `<style>${css}</style>`,
    );
    expect(styles?.[0]?.css).toContain("fill:none");
  });

  it("knows a book again by its content, not by where it came from", async () => {
    const bytes = (text: string) =>
      oneChapter()
        .file("one.xhtml", text, { date: new Date(0) })
        .generateAsync({ type: "arraybuffer" });
    const first = await bytes("<html/>");
    expect(epubId(first.slice(0))).toBe(epubId(first));
    expect(epubId(await bytes("<html><body/></html>"))).not.toBe(epubId(first));
  });

  it("removes addresses that image functions take as strings", async () => {
    const { html, styles } = await chapter(
      `<p style='background:image-set("https://a.test/1" 1x)'>a</p><p style='background:-webkit-image-set("https://a.test/2" 1x)'>b</p>`,
      {},
      `<style>p{background:IMAGE-SET("https://a.test/3" 1x);color:red} b{content:-webkit-image-set("https://a.test/4" 1x)}</style>`,
    );
    expect(html + JSON.stringify(styles)).not.toContain("a.test");
    expect(JSON.stringify(styles)).toContain("color:red");
  });

  it("leaves out references that lead through too many others or back to themselves", async () => {
    const page = await chapter(
      svg(
        `<g id="l0">${shape}</g>${levels(5, (from, to) => `<g id="${to}"><use href="#${from}"/></g>`)}<g id="self"><use href="#self"/></g>`,
      ),
    );
    expect(page.html.match(/<use href="#\w+"/g)).toEqual([
      '<use href="#l0"',
      '<use href="#l1"',
      '<use href="#l2"',
      // The one that was left out starts the count again.
      '<use href="#l4"',
    ]);
  });

  it("limits the SVG copies of a whole chapter, across its images", async () => {
    const heavy = svg(
      `<g id="l0">${shape}</g>${levels(4, (from, to) => `<g id="${to}">${uses(`#${from}`)}</g>`)}`,
    );
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${i}.svg`, heavy]));
    const images = Object.keys(files).map((name) => `<img src="${name}" alt="${name}"/>`);
    const archive = oneChapter().file("one.xhtml", `<html><body>${images.join("")}</body></html>`);
    for (const [name, content] of Object.entries(files)) archive.file(name, content);
    const page = await (await openEpub(archive)).page(0);
    const sources = await Promise.all(page.assets.map(async (url) => (await fetch(url)).text()));
    for (const url of page.assets) URL.revokeObjectURL(url);
    expect(sources).toHaveLength(30);
    // The first images keep their copies; the rest are drawn without them.
    expect(sources[0]).toContain("<use href");
    expect(sources.at(-1)).not.toContain("<use href");
    expect(drawn(sources.join(""))).toBeLessThan(110_000);
  });

  it("stops repeating a large SVG image once a chapter has drawn enough of it", async () => {
    const large = svg("<g/>".repeat(5_000));
    const image = '<img src="a.svg" alt="again"/>';
    const page = await chapter(
      image.repeat(100),
      { "a.svg": large },
      "<style>p{background:url(a.svg)}</style>",
    );
    expect(page.html.match(/<img /g)).toHaveLength(20);
    expect(page.html.match(/again/g)).toHaveLength(100);
  });

  it("keeps the clip paths, gradients, markers and repeated images of ordinary drawings", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => i);
    const drawing = svg(
      `<defs><style>${ids.map((i) => `.c${i}{clip-path:url(#clip${i})}`).join("")} .g{fill:url(#shade)}</style>` +
        `<linearGradient id="shade"><stop offset="0"/></linearGradient><marker id="arrow">${shape}</marker>` +
        `${ids.map((i) => `<clipPath id="clip${i}"><rect width="1" height="1"/></clipPath>`).join("")}</defs>` +
        ids
          .map(
            (i) => `<g class="c${i}"><path class="g" d="M0 0h1h1" marker-end="url(#arrow)"/></g>`,
          )
          .join(""),
    );
    const page = await chapter(`${drawing}${'<img src="a.svg" alt=""/>'.repeat(100)}`, {
      "a.svg": svg(`<g id="dot">${shape}</g><use href="#dot"/>`),
    });
    expect(page.html.match(/marker-end="url\(#arrow\)"/g)).toHaveLength(60);
    expect(page.html.match(/<img /g)).toHaveLength(100);
    expect(page.html.match(/style="clip-path:url\(#clip\d+\)"/g)).toHaveLength(60);
    expect(page.html.match(/style="fill:url\(#shade\)"/g)).toHaveLength(60);
  });

  it("keeps the backgrounds and drawings of an ordinary book", async () => {
    const page = await chapter(
      `<h1 id="ch.1" class="title">One</h1>${'<p class="body">Text <a href="#fn:1">1</a></p>'.repeat(2_000)}<hr class="ornament"/>` +
        `<ul>${"<li>Item</li>".repeat(100)}</ul><p id="fn:1">Note</p>` +
        svg(
          `<defs><path id="SVGID_1_" d="M0 0h9v9z"/><mask id="mask-2"><use xlink:href="#SVGID_1_"/></mask></defs>` +
            `<clipPath id="SVGID_2_"><use xlink:href="#SVGID_1_"/></clipPath>` +
            `<g mask="url(#mask-2)"><g style="clip-path:url(#SVGID_2_);fill:red"><path d="M0 0h1"/></g></g>`,
        ),
      { "orn.svg": svg(shape.repeat(20)) },
      `<style>body{background:url("orn.svg") no-repeat} .title,.ornament{background:url(orn.svg)} ul{list-style-image:url(orn.svg)}
        p.body{background:inherit;color:inherit} #ch\\.1::before{content:"\\201C"} #fn\\:1{color:#abc}</style>`,
    );
    const css = page.styles!.map((style) => style.css).join("");
    expect(css.match(/url\("blob:/g)).toHaveLength(3);
    expect(css).toContain("color:inherit");
    expect(css).toContain('#t3-id-ch_2e_1::before{content:"\\201C"}');
    expect(css).toContain("#t3-id-fn_3a_1{color:#abc}");
    expect(page.html).toContain('<h1 id="t3-id-ch_2e_1" class="title">');
    expect(page.html.match(/<use href="#SVGID_1_">/g)).toHaveLength(2);
    expect(page.html).toContain(
      '<g mask="url(#mask-2)"><g style="fill:red;clip-path:url(#SVGID_2_)">',
    );
  });

  it("keeps names only on links and shows a form as plain content", async () => {
    const page = await chapter(
      '<a name="note">n</a><p name="body">p</p><form id="t" name="forms"><input name="scrollIntoView"/></form><video name="defaultView"/>',
    );
    expect(page.html).toBe(
      '<a name="note">n</a><p>p</p><div id="t"><input disabled></div><video controls playsinline></video>',
    );
  });

  it("removes remote addresses whose url() is spelled with escapes", async () => {
    const page = await chapter(
      '<p style="background:u\\72l(https://example.test/a.png)">p</p>',
      {},
      "<style>p{background:\\75\\000072 \\6C(https://example.test/b.png)}</style>",
    );
    expect(`${page.html}${page.styles?.[0]?.css}`).not.toContain("example.test");
  });

  it("shows chapters whose embedded fonts are larger than the markup limit", async () => {
    const font = new Uint8Array(13 * 1024 * 1024);
    font.set(new TextEncoder().encode("OTTO"));
    const face = '@font-face{font-family:A;src:url("a.otf")}';
    const page = await (
      await openEpub(
        oneChapter()
          .file(
            "one.xhtml",
            `<html><head><style>${face.repeat(4)}</style></head><body><p>本文</p></body></html>`,
          )
          .file("a.otf", font),
      )
    ).page(0);
    expect(page.html).toBe("<p>本文</p>");
    const css = page.styles![0]!.css;
    expect(css.match(/url\("data:font\/otf/g)).toHaveLength(2);
    expect(css.match(/url\(about:blank\)/g)).toHaveLength(2);
  });

  it("refuses books with DRM and reports excessive nesting through the preview error code", async () => {
    await expect(openEpub(oneChapter().file("META-INF/license.lcpl", "{}"))).rejects.toMatchObject({
      code: "epub-drm",
    });
    await expect(
      openEpub(
        oneChapter().file(
          "META-INF/encryption.xml",
          '<encryption xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/></enc:EncryptedData></encryption>',
        ),
      ),
    ).rejects.toMatchObject({ code: "epub-drm" });
    expect(() => parseXml("<section>".repeat(104) + "text" + "</section>".repeat(104))).toThrow(
      expect.objectContaining({ code: "xml-too-deep" }),
    );
  });

  it("names EPUB chapters from only the matching branch of an epub:switch", async () => {
    const math = "http://www.w3.org/1998/Math/MathML";
    const pi = `<epub:switch><epub:case required-namespace="${math}"><math xmlns="${math}"><mi>π</mi></math></epub:case><epub:default>pi</epub:default></epub:switch>`;
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Digits of ${pi}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>Area and ${pi}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Digits of π" }]);
    expect((await book.page(1)).title).toBe("Area and π");
  });

  it("keeps raised and lowered numbers in EPUB chapter titles", async () => {
    // Pandoc writes H~2~O and m^2^ headings into nav.xhtml as <sub> and <sup>.
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Water is H<sub>2</sub>O</a></li>
          <li><a href="b.xhtml">Area in m<sup>2</sup> and Na<sup>+</sup>, 10<sup>6 </sup>rows</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      .file(
        "b.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Area in m<sup>2</sup></h1></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Water is H₂O" },
      { index: 1, title: "Area in m² and Na⁺, 10⁶ rows" },
    ]);
    expect((await book.page(1)).title).toBe("Area in m²");
  });

  it("keeps raised and lowered MathML numbers in EPUB chapter titles", async () => {
    // Pandoc writes a $x^2 = 4$ heading into nav.xhtml as MathML, not as <sup>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Solving ${math("<mrow><msup><mi>x</mi><mn>2</mn></msup><mo>=</mo><mn>4</mn></mrow>")} for ${math("<msqrt><mn>2</mn></msqrt>")} and ${math("<mfrac><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mn>2</mn></mfrac>")}</a></li>
          <li><a href="b.xhtml">Terms ${math("<msub><mi>a</mi><mn>1</mn></msub>")}, ${math("<msup><mn>10</mn><mrow><mo>−</mo><mn>3</mn></mrow></msup>")}, ${math("<msup><mi>x</mi><mi>n</mi></msup>")} and ${math("<msup><mi>x</mi><mfrac><mn>1</mn><mn>2</mn></mfrac></msup>")}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Area in ${math("<msup><mi>m</mi><mn>2</mn></msup>")} of side ${math("<msqrt><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow></msqrt>")}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Solving x²=4 for √2 and (a+b)/2" },
      { index: 1, title: "Terms a₁, 10⁻³, xn and x1/2" },
    ]);
    expect((await book.page(1)).title).toBe("Area in m² of side √(x+1)");
  });

  it("keeps the index of MathML roots in EPUB chapter titles", async () => {
    // Pandoc writes a $\sqrt[3]{125}$ heading into nav.xhtml and the chapter as <mroot>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
          <item id="c" href="c.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/><itemref idref="c"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Cube root ${math("<mroot><mn>125</mn><mn>3</mn></mroot>")}</a></li>
          <li><a href="b.xhtml">Fourth root ${math("<mroot><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><mn>4</mn></mroot>")}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Side ${math("<mroot><mn>125</mn><mn>3</mn></mroot>")}</h1></body></html>`,
      )
      // An index that is itself a root is read once, not once per nesting level per level.
      .file(
        "c.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${math(
          "<mroot><mn>2</mn>".repeat(40) + "<mn>3</mn>" + "</mroot>".repeat(40),
        )}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Cube root ³√125" },
      { index: 1, title: "Fourth root ⁴√(x+1)" },
    ]);
    expect((await book.page(1)).title).toBe("Side ³√125");
    expect((await book.page(2)).title).toBe(`${"2".repeat(39)}³√2`);
  });

  it("keeps MathML spaces between words and numbers in EPUB chapter titles", async () => {
    // Pandoc writes $5\,\mathrm{kg}$ and $10\,000$ headings with <mspace width="0.167em"/>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow>${body}</mrow><annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const kg =
      '<mn>5</mn><mspace width="0.167em" /><mrow><mi mathvariant="normal">k</mi><mi mathvariant="normal">g</mi></mrow>';
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Lifting ${math(kg)} and ${math('<mn>10</mn><mspace width="0.167em" /><mn>000</mn>')} stars</a></li>
          <li><a href="b.xhtml">Case ${math('<mi>x</mi><mo>=</mo><mn>1</mn><mspace width="1em" /><mi>y</mi><mo>=</mo><mn>2</mn>')}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      // \quad and \thinspace keep a space between numbers; a zero, negative or missing width joins, and a space
      // beside an operator is left out, as in the document text.
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${math(
          '<mn>1</mn><mspace width="1em"/><mn>2</mn><mspace width="thinmathspace"/><mn>3</mn>' +
            '<mspace width="-0.167em"/><mn>4</mn><mspace width="0em"/><mn>5</mn><mspace/><mn>6</mn>' +
            '<mspace width="5e-1em"/><mn>7</mn>',
        )} ${math('<mi>a</mi><mspace width="0.167em"/><mo>+</mo><mspace width="0.167em"/><mi>b</mi>')}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Lifting 5 kg and 10 000 stars" },
      { index: 1, title: "Case x=1 y=2" },
    ]);
    expect((await book.page(1)).title).toBe("1 2 3456 7 a+b");
  });

  it("keeps both MathML scripts of a number raised and lowered in EPUB chapter titles", async () => {
    // Pandoc writes $\mathrm{SO}_4^{2-}$ and $x_1^2$ headings into nav.xhtml as <msubsup>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Sulfate ${math('<msubsup><mrow><mi mathvariant="normal">S</mi><mi mathvariant="normal">O</mi></mrow><mn>4</mn><mrow><mn>2</mn><mo>−</mo></mrow></msubsup>')}, ${math("<msubsup><mi>x</mi><mn>1</mn><mn>2</mn></msubsup>")} and ${math("<msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup>")}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Sulfate SO₄²⁻, x₁² and xi2" }]);
  });

  it("keeps MathML binomials and matrix rows and cells apart in EPUB chapter titles", async () => {
    // Pandoc writes $\binom{6}{3}$ as a fraction without a bar between stretchy brackets.
    const binomial =
      '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mo stretchy="true" form="prefix">(</mo><mfrac linethickness="0"><mn>6</mn><mn>3</mn></mfrac><mo stretchy="true" form="postfix">)</mo></mrow><annotation encoding="application/x-tex">\\binom{6}{3}</annotation></semantics></math>';
    // Pandoc writes $\begin{pmatrix}1 & 23\\ 4 & 5\end{pmatrix}$ this way.
    const matrix =
      '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mo stretchy="true" form="prefix">(</mo><mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>23</mn></mtd></mtr><mtr><mtd><mn>4</mn></mtd><mtd><mn>5</mn></mtd></mtr></mtable><mo stretchy="true" form="postfix">)</mo></mrow><annotation encoding="application/x-tex">A</annotation></semantics></math>';
    // Its $\begin{aligned}a &= b\\ c &= d\end{aligned}$ closes the gap before each equals sign.
    const aligned =
      '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><mtable><mtr><mtd columnalign="right" style="text-align: right; padding-right: 0"><mi>a</mi></mtd><mtd columnalign="left" style="text-align: left; padding-left: 0"><mo>=</mo><mi>b</mi></mtd></mtr><mtr><mtd columnalign="right" style="text-align: right; padding-right: 0"><mi>c</mi></mtd><mtd columnalign="left" style="text-align: left; padding-left: 0"><mo>=</mo><mi>d</mi></mtd></mtr></mtable></math>';
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Choosing ${binomial} from ${matrix} when ${aligned}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Choosing (6 3) from (1 23; 4 5) when a=b; c=d" },
    ]);
  });

  it("ignores formatting whitespace inside MathML scripts in EPUB chapter titles", async () => {
    const power = `<math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mn>10</mn><mrow>
      <mo>−</mo>
      <mn>3</mn>
    </mrow></msup></math>`;
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Scale ${power}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Scale 10⁻³" }]);
  });

  it("leaves MathML annotations out of EPUB chapter titles", async () => {
    const math = (tex: string, body: string) =>
      `<math xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">${tex}</annotation></semantics></math>`;
    const energy = math(
      "E=mc^2",
      "<mrow><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow>",
    );
    const pi = math("\\pi", "<mi>π</mi>");
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Proof of ${energy}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Area and ${pi}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Proof of E=mc²" }]);
    expect((await book.page(1)).title).toBe("Area and π");
  });

  it("leaves the metadata, description and style sheet of an inline SVG out of EPUB chapter titles", async () => {
    // Inkscape saves RDF metadata in every SVG, Sketch a description and Illustrator a style sheet;
    // the page shows none of them.
    const icon = (name: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cc="http://creativecommons.org/ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" viewBox="0 0 10 10"><title>${name}</title><desc>Created with Sketch.</desc><metadata><rdf:RDF><cc:Work rdf:about=""><dc:format>image/svg+xml</dc:format></cc:Work></rdf:RDF></metadata><defs><style>.cls-1{fill:none}</style></defs><circle class="cls-1" cx="5" cy="5" r="4"/></svg>`;
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">${icon("Star")} Getting started</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${icon("Leaf")} Plants<script>init()</script><noscript>No JS</noscript><template>Tpl</template></h1></body></html>`,
      );
    const book = await openEpub(archive);
    // The SVG's own title names it, as an image's alt text does.
    expect(book.contents).toEqual([{ index: 0, title: "Star Getting started" }]);
    expect((await book.page(1)).title).toBe("Leaf Plants");
  });

  it("names EPUB contents links by the elements their aria-labelledby references", async () => {
    const archive = new JSZip()
      .file("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml" aria-labelledby="route north" aria-label="Map"><img alt="Map"/></a></li>
          <li><a href="b.xhtml" aria-labelledby="missing" aria-label="South">Map</a></li>
          <li><a href="a.xhtml#more" aria-labelledby="named">More</a></li>
        </ol></nav><span id="north">North</span><img id="route" aria-hidden="true" alt="Route"/>
        <span id="named" aria-label="Appendix">Ignored</span></body></html>`,
      )
      .file("a.xhtml", '<html><body><p id="more">First</p></body></html>')
      .file("b.xhtml", "<html><body>Second</body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Route North" },
      { index: 1, title: "South" },
      { index: 0, anchor: "more", title: "Appendix" },
    ]);
    expect(book.chapters[0]?.title).toBe("Route North");
  });

  it("leaves aria-hidden icon text out of EPUB contents titles", async () => {
    // Material Symbols draws "menu_book" as an icon; the link's accessible name is "Chapter One".
    const archive = new JSZip()
      .file("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml"><span aria-hidden="true" class="icon">menu_book</span> Chapter One</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First</p></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Chapter One" }]);
  });

  it("keeps hidden text inside a hidden element that names an EPUB contents link", async () => {
    const archive = new JSZip()
      .file("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml" aria-labelledby="r">Map</a></li>
        </ol></nav><span id="r" aria-hidden="true">Route <b aria-hidden="true">North</b></span></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First</p></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Route North" }]);
  });

  it("keeps EPUB data URL images and fonts that declare MIME parameters", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const archive = oneChapter()
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body><img alt="Kept" src="data:image/png;charset=utf-8;base64,${png}"/><img alt="Not base64" src="data:image/png;charset=utf-8,${png}"/><img alt="SVG" src="data:image/svg+xml;charset=utf-8;base64,PHN2Zz4="/></body></html>`,
      )
      .file(
        "book.css",
        '@font-face{src:url("data:font/woff2;charset=utf-8;base64,d09GMgAAAAAAAAAA")}',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Kept" src="${page.assets[0]}"`);
    expect(page.html).toContain("Not base64SVG");
    expect(page.styles).toEqual([
      { css: '@font-face{src:url("data:font/woff2;base64,d09GMgAAAAAAAAAA")}', media: "" },
    ]);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("keeps EPUB data URL images with fragments or percent-encoded base64", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const encoded = encodeURIComponent(png);
    const archive = oneChapter()
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body>` +
          `<img alt="Fragment" src="data:image/png;base64,${png}#icon"/>` +
          `<img alt="Encoded" src="data:image/png; base64 ,${encoded}"/>` +
          `</body></html>`,
      )
      .file("book.css", `.bg{background:url("data:image/png;base64,${png}#iefix")}`);
    const page = await (await openEpub(archive)).page(0);
    const fragment = /alt="Fragment" src="([^"]+)"/.exec(page.html)?.[1];
    const encodedSrc = /alt="Encoded" src="([^"]+)"/.exec(page.html)?.[1];
    expect(page.assets).toHaveLength(2);
    expect(page.assets).toEqual(expect.arrayContaining([fragment, encodedSrc]));
    expect(page.styles).toEqual([{ css: `.bg{background:url("${fragment}")}`, media: "" }]);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("shows an EPUB object image given as a data URL", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    ).toString("base64");
    const archive = oneChapter().file(
      "one.xhtml",
      `<html><body><object data="data:image/jpeg;base64,${jpeg}" type="image/jpeg">Map</object></body></html>`,
    );
    const page = await (await openEpub(archive)).page(0);
    const src = /<img[^>]* src="([^"]+)"/.exec(page.html)?.[1];
    expect(src).toBeDefined();
    expect(page.assets).toContain(src);
    expect(page.html).toContain('alt="Map"');
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps EPUB data URL images declared as image/jpg", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    ).toString("base64");
    const archive = oneChapter().file(
      "one.xhtml",
      `<html><body><img alt="Photo" src="data:image/jpg;base64,${jpeg}"/></body></html>`,
    );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Photo" src="${page.assets[0]}"`);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("keeps EPUB data URL fonts declared with legacy font types", async () => {
    const archive = oneChapter()
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file(
        "book.css",
        '@font-face{src:url("data:application/x-font-woff;charset=utf-8;base64,d09GRgAAAAAAAAAA"),url("data:font/truetype;charset=utf-8;base64,AAEAAAAAAAAAAAAA"),url("data:font/opentype;base64,T1RUTwAAAAAAAAAA")}',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([
      {
        css: '@font-face{src:url("data:font/woff;base64,d09GRgAAAAAAAAAA"),url("data:font/ttf;base64,AAEAAAAAAAAAAAAA"),url("data:font/otf;base64,T1RUTwAAAAAAAAAA")}',
        media: "",
      },
    ]);
  });

  it("keeps EPUB data URL fonts and images labelled application/octet-stream", async () => {
    // Fontello's embedded CSS labels its icon font this way; browsers sniff generic data URLs.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const archive = oneChapter()
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body><img alt="Kept" src="data:application/octet-stream;base64,${png}"/></body></html>`,
      )
      .file(
        "book.css",
        "@font-face{src:url('data:application/octet-stream;base64,d09GRgAAAAAAAAAA') format('woff')}",
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Kept" src="${page.assets[0]}"`);
    expect(page.styles).toEqual([
      {
        css: "@font-face{src:url(\"data:font/woff;base64,d09GRgAAAAAAAAAA\") format('woff')}",
        media: "",
      },
    ]);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("leaves out data URL images that are too large to decode or are not images", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
      "base64",
    );
    const wide = Buffer.from(png);
    wide.writeUInt32BE(12_000, 16);
    wide.writeUInt32BE(12_000, 20);
    const heavy = Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]);
    const script = Buffer.from("<script>alert(1)</script>");
    const archive = oneChapter().file(
      "one.xhtml",
      `<html><body>${[
        ["wide", "image/png", wide],
        ["heavy", "image/png", heavy],
        ["page", "text/html", script],
        ["disguised", "image/png", script],
      ]
        .map(
          ([alt, type, data]) =>
            `<img alt="[${alt}]" src="data:${type};base64,${(data as Buffer).toString("base64")}"/>`,
        )
        .join("")}</body></html>`,
    );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toBe("[wide][heavy][page][disguised]");
    expect(page.assets).toEqual([]);
  });

  it("loads local EPUB captions and the narration cues for the current chapter", async () => {
    const archive = container()
      .file(
        "book.opf",
        `<package><manifest>
          <item id="chapter" href="book/chapter.xhtml" media-type="application/xhtml+xml" media-overlay="read"/>
          <item id="read" href="overlays/chapter.smil" media-type="application/smil+xml"/>
          <item id="captions" href="captions.xml" media-type="application/ttml+xml"/>
          <item id="captions-dfxp" href="captions-dfxp.xml" media-type="application/ttaf+xml"/>
          <item id="captions-ext" href="captions-ext.dfxp" media-type="application/xml"/>
          <item id="clip" href="clip.mp4" media-type="video/mp4"/>
        </manifest><spine><itemref idref="chapter"/></spine></package>`,
      )
      .file(
        "book/chapter.xhtml",
        `<html><body><p id="line-1">First line</p>
          <video autoplay=""><track kind="captions" srclang="en" label="English" src="../captions.xml" default=""/>
          <track kind="captions" srclang="fr" label="French" src="../captions-dfxp.xml"/>
          <track kind="captions" srclang="es" label="Spanish" src="../captions-ext.dfxp"/>
          <track kind="captions" src="https://example.test/remote.vtt"/>
          <source src="../clip.mp4#t=00:01:00,00:02:00"/><source src="../clip.mp4#t=,120"/>
          <source src="../clip.mp4#t=npt:2.5,4.25"/></video>
        </body></html>`,
      )
      .file(
        "captions.xml",
        `<tt xmlns="http://www.w3.org/ns/ttml"><body><div begin="1s" timeContainer="seq">
          <div><p begin="500ms" dur="2s">Tea &amp; coffee<br/>served.</p></div>
          <p begin="500ms" end="2s">Thanks.</p>
        </div></body></tt>`,
      )
      .file(
        "captions-dfxp.xml",
        `<tt xmlns="http://www.w3.org/2006/04/ttaf1"><body><div><p begin="0s" end="1.5s">Bonjour.</p></div></body></tt>`,
      )
      .file(
        "captions-ext.dfxp",
        `<tt xmlns="http://www.w3.org/2006/04/ttaf1"><body><div><p begin="1s" dur="1.5s">Hola.</p></div></body></tt>`,
      )
      .file(
        "overlays/chapter.smil",
        `<smil xmlns="http://www.w3.org/ns/SMIL"><body><seq>
          <par><text src="../book/chapter.xhtml#line%2D1"/><audio src="../read.mp3" clipBegin="npt=2s" clipEnd="00:03.250"/></par>
          <par><text src="../book/other.xhtml#skip"/><audio src="../read.mp3"/></par>
          <par><text src="../book/chapter.xhtml#line-1"/><audio src="https://example.test/remote.mp3"/></par>
        </seq></body></smil>`,
      )
      .file("read.mp3", new Uint8Array([255, 251, 16, 0]))
      .file("clip.mp4", new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]));
    const page = await (await openEpub(archive)).page(0);
    try {
      const tracks = page.html.match(/<track [^>]*>/g);
      expect(tracks).toHaveLength(3);
      expect(tracks?.[0]).toContain('kind="captions" srclang="en" label="English" default');
      expect(tracks?.[1]).toContain('kind="captions" srclang="fr" label="French"');
      expect(tracks?.[2]).toContain('kind="captions" srclang="es" label="Spanish"');
      expect(page.html).toContain("<video controls playsinline>");
      const captions = await Promise.all(
        (tracks ?? []).map(async (track) => {
          const response = await fetch(track.match(/src="([^"]+)"/)?.[1] ?? "");
          return { type: response.headers.get("Content-Type"), text: await response.text() };
        }),
      );
      expect(captions).toEqual([
        {
          type: "text/vtt",
          text: "WEBVTT\n\n00:00:01.500 --> 00:00:03.500\nTea &amp; coffee\nserved.\n\n00:00:04.000 --> 00:00:05.500\nThanks.\n",
        },
        { type: "text/vtt", text: "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nBonjour.\n" },
        { type: "text/vtt", text: "WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nHola.\n" },
      ]);
      expect(page.html.match(/#t=[\d.,]+(?=")/g)).toEqual(["#t=60,120", "#t=0,120", "#t=2.5,4.25"]);
      expect(page.narration).toEqual([
        { src: page.assets.at(-1), begin: 2, end: 3.25, anchor: "line-1" },
      ]);
    } finally {
      for (const url of page.assets) URL.revokeObjectURL(url);
    }
  });

  it("keeps an EPUB video poster given as a data URL", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    ).toString("base64");
    const archive = oneChapter()
      .file("clip.mp4", new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]))
      .file(
        "one.xhtml",
        `<html><body><video src="clip.mp4" poster="data:image/jpeg;base64,${jpeg}"></video></body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    const poster = /poster="([^"]+)"/.exec(page.html)?.[1];
    expect(poster).toBeDefined();
    expect(page.assets).toContain(poster);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps EPUB audio and video sources given as data URLs", async () => {
    const wav = Buffer.from("524946462400000057415645", "hex").toString("base64");
    const mp4 = Buffer.from("000000106674797069736f6d00000000", "hex").toString("base64");
    const m4a = Buffer.from("00000010667479704d34412000000000", "hex").toString("base64");
    const ogg = Buffer.from("4f67675300020000", "hex").toString("base64");
    const webm = Buffer.from("1a45dfa39f42868101", "hex").toString("base64");
    const mp3 = Buffer.from("49443303000000000000", "hex").toString("base64");
    const mp3Frame = Buffer.from("fffb9000", "hex").toString("base64");
    const webp = Buffer.from("524946462400000057454250", "hex").toString("base64");
    const archive = oneChapter().file(
      "one.xhtml",
      `<html><body>
          <audio id="direct" src="data:audio/wav;base64,${wav}"></audio>
          <audio id="source"><source src="data:audio/x-wav;base64,${wav}" type="audio/wave"/><source src='data:audio/ogg; codecs="opus";base64,${ogg}'/><source src="data:audio/webm;base64,${webm}"/><source src="data:audio/mp3;base64,${mp3}"/><source src="data:audio/mpeg;base64,${mp3Frame}"/><source src="data:audio/x-m4a;base64,${m4a}"/><source src="data:audio/wav;base64,${webp}"/><source src="data:audio/wav;base64,${mp4}"/><source src="data:text/html;base64,PGI+eDwvYj4="/><source src="data:audio/wav,RIFF0000WAVE"/></audio>
          <video id="clip" src="data:video/mp4;codecs=avc1.42E01E%2Cmp4a.40.2;base64,${mp4}"><source src="data:video/webm;base64,${webm}"/></video>
        </body></html>`,
    );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(9);
    expect(page.html).toContain(`<audio id="direct" src="${page.assets[0]}" controls></audio>`);
    expect(page.html).toContain(`<source type="audio/wav" src="${page.assets[1]}">`);
    expect(page.html).toContain(
      `<video id="clip" src="${page.assets[7]}" controls playsinline><source src="${page.assets[8]}"></video>`,
    );
    expect(page.html.match(/<source\b/g)).toHaveLength(7);
    const types = await Promise.all(
      page.assets.map(async (url) => (await fetch(url)).headers.get("Content-Type")),
    );
    expect(types).toEqual([
      "audio/wav",
      "audio/wav",
      "audio/ogg",
      "audio/webm",
      "audio/mpeg",
      "audio/mpeg",
      "audio/mp4",
      "video/mp4",
      "video/webm",
    ]);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it.each([
    ["percent-encoded", "My%20Book/book%201.opf", "My Book/book 1.opf", "My Book/one.xhtml"],
    ["literal percent", "My%20Book/book.opf", "My%20Book/book.opf", "My%20Book/one.xhtml"],
    ["malformed percent", "Book%ZZ/book.opf", "Book%ZZ/book.opf", "Book%ZZ/one.xhtml"],
    ["space-padded", " Book/book.opf ", " Book/book.opf ", " Book/one.xhtml"],
  ])(
    "reads EPUB packages with %s rootfile paths",
    async (_label, fullPath, packagePath, chapterPath) => {
      const archive = new JSZip()
        .file(
          "META-INF/container.xml",
          `<container><rootfiles><rootfile full-path="${fullPath}"/></rootfiles></container>`,
        )
        .file(
          packagePath,
          '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
        )
        .file(
          chapterPath,
          "<html><head><title>First</title></head><body><p>Hello</p></body></html>",
        );
      const book = await openEpub(archive);
      expect(await book.page(0)).toMatchObject({ title: "First", html: "<p>Hello</p>" });
    },
  );
});
