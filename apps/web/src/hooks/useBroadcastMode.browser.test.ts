import { expect, it, vi } from "vite-plus/test";
import { formatHeadlessServeOutput } from "@t3tools/shared/pairingOutput";
import { rememberPrivateNames, setBroadcastMask, startBroadcastMask } from "~/broadcastMask";
import { maskBroadcastText } from "./useBroadcastMode";

it("keeps composer chip labels separate from the prompt when masking prices", async () => {
  const editor = document.createElement("div");
  editor.className = "composer-tiptap";
  editor.contentEditable = "true";
  editor.innerHTML = '<p><span contenteditable="false"><button>1:07</button></span> </p>';
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const paragraph = editor.querySelector("p")!;
  const label = editor.querySelector("button")!;
  const prompt = paragraph.lastChild as Text;
  const masked = () =>
    Array.from(CSS.highlights.get("broadcast")!, (range) =>
      range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
    );

  prompt.appendData("$");
  await Promise.resolve();
  expect(masked()).toEqual([]);
  paragraph.prepend("$");
  prompt.data = "250";
  await Promise.resolve();
  expect(masked()).toEqual([]);

  label.textContent = "demo@example.org";
  prompt.data = " $250";
  await Promise.resolve();
  expect(masked().sort()).toEqual(["$250", "demo@example.org"]);
});

it("masks pasted and streamed credentials without editing the underlying message", async () => {
  const editor = document.createElement("p");
  editor.contentEditable = "true";
  editor.textContent = "Contact demo@example.org";
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const field = document.createElement("input");
  document.body.append(field);
  using _field = { [Symbol.dispose]: () => field.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const expectFieldMasked = (masked: boolean) =>
    vi.waitFor(() => expect(field.hasAttribute("data-broadcast-mask")).toBe(masked));
  field.setAttribute("value", "192.0.2.1");
  await expectFieldMasked(true);
  field.removeAttribute("value");
  await expectFieldMasked(false);
  field.value = "demo@example.org";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(true);
  field.value = "public";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(false);
  const expectMasked = (...expected: string[]) =>
    vi.waitFor(() => {
      const masked = Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
        range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
      );
      expect(masked).toEqual(expected);
    });
  await expectMasked("demo@example.org");
  const text = document.createTextNode(" at 192.0.2.1");
  editor.append(text);
  await expectMasked("demo@example.org", "192.0.2.1");
  text.data = " sk-ant-api03-fakeSecret";
  await expectMasked("demo@example.org", "sk-ant-api03-fakeSecret");
  await vi.waitFor(() =>
    expect(editor.textContent).toBe("Contact demo@example.org sk-ant-api03-fakeSecret"),
  );
  const suffix = document.createElement("strong");
  suffix.textContent = "example.org";
  editor.replaceChildren("demo@", suffix);
  await expectMasked("demo@", "example.org");
  const preview = document.createElement("div");
  const shadow = preview.attachShadow({ mode: "open" });
  shadow.innerHTML = "<div data-line><span>file@</span><span>example.org</span></div>";
  editor.replaceWith(preview);
  await expectMasked("file@", "example.org");
  const price = document.createElement("span");
  const amount = document.createTextNode("12.50");
  price.append(amount, " USD");
  shadow.replaceChildren(price);
  await expectMasked("12.50", " USD");
  amount.data = "8.00";
  await expectMasked("8.00", " USD");
  shadow.textContent = "192.0.2.1";
  await expectMasked("192.0.2.1");
  preview.remove();
  await expectMasked();
});

function maskedText() {
  return Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
    range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
  );
}

it("covers a machine's name already on screen once the app learns it", async () => {
  const label = document.createElement("span");
  label.textContent = "Runs on lighthouse";
  document.body.append(label);
  using _label = { [Symbol.dispose]: () => label.remove() };
  startBroadcastMask();
  using _mode = { [Symbol.dispose]: () => setBroadcastMask(false) };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  expect(maskedText()).toEqual([]);
  // In the same task, so no frame shows the name.
  rememberPrivateNames(["lighthouse"]);
  expect(maskedText()).toEqual(["lighthouse"]);
});

it("joins a highlighted line so a match inside a value does not split it", () => {
  const line = document.createElement("span");
  line.dataset.broadcastLine = "";
  line.innerHTML = "to <mark>demo</mark><span>@example.org</span>";
  document.body.append(line);
  using _line = { [Symbol.dispose]: () => line.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  expect(maskedText()).toEqual(["demo", "@example.org"]);
});

it("redacts tooltips and placeholders the browser draws, and puts them back", async () => {
  const field = document.createElement("input");
  field.title = "/home/alice/app";
  field.placeholder = "demo@example.org";
  document.body.append(field);
  using _field = { [Symbol.dispose]: () => field.remove() };
  const stop = maskBroadcastText(document);
  expect(field.title).toBe("/home/•••/app");
  expect(field.placeholder).toBe("•••");
  // The app writes a new title while masked: the mask follows it and restores the new one.
  field.title = "/home/alice/other";
  await vi.waitFor(() => expect(field.title).toBe("/home/•••/other"));
  stop?.();
  expect(field.title).toBe("/home/alice/other");
  expect(field.placeholder).toBe("demo@example.org");
});

it("covers the code and links a pairing command left in a conversation", async () => {
  const output = formatHeadlessServeOutput({
    connectionString: "http://192.0.2.7:3773",
    token: "ABCDEFGH2345",
    pairingUrl: "http://192.0.2.7:3773/pair#token=ABCDEFGH2345",
  });
  const pre = document.createElement("pre");
  pre.innerHTML = "<code></code>";
  pre.firstElementChild!.textContent = output;
  document.body.append(pre);
  using _pre = { [Symbol.dispose]: () => pre.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  await vi.waitFor(() => {
    let shown = output;
    const ranges = Array.from(CSS.highlights.get("broadcast") ?? []);
    for (const range of ranges.toSorted((a, b) => b.startOffset - a.startOffset)) {
      shown = shown.slice(0, range.startOffset) + shown.slice(range.endOffset);
    }
    expect(shown).toContain("App link: \n");
    expect(shown).not.toMatch(/[▀▄█]|192|ABCD|pairingUrl/);
  });
});
