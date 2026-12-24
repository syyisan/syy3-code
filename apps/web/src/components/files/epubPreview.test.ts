import JSZip from "jszip";
import { describe, expect, it } from "vite-plus/test";

import { parseXml } from "./documentPreviewXml";
import { openEpub } from "./epubPreview";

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
    expect(page.styles).toEqual([{ css, media: "" }]);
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
    expect(await (await fetch(few.assets[0]!)).text()).not.toContain("href=");
    for (const url of few.assets) URL.revokeObjectURL(url);
    expect((await book.page(1)).html).not.toContain("href=");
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
