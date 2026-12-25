import { describe, expect, it, vi } from "vite-plus/test";
import { createComposerDraftImageStorage } from "./composerDraftImageStorage";

const NAME = "drafts";
const picture = (id: string) => `data:image/png;base64,${id}`;
const draftsWith = (...pictures: string[]) => ({
  draftsByThreadKey: { thread: { attachments: pictures.map((dataUrl) => ({ dataUrl })) } },
});

/** Like localStorage, entries are own enumerable keys and the methods are not. */
function makeStorage() {
  const entries: Record<string, string> = {};
  const methods = {
    getItem: (key: string) => entries[key] ?? null,
    setItem: (key: string, value: string) => {
      entries[key] = value;
    },
    removeItem: (key: string) => {
      delete entries[key];
    },
  };
  for (const [key, value] of Object.entries(methods)) {
    Object.defineProperty(entries, key, { value, enumerable: false, writable: true });
  }
  return { entries, storage: entries as typeof entries & typeof methods };
}

function openTab(storage: ReturnType<typeof makeStorage>["storage"]) {
  const images = createComposerDraftImageStorage(storage);
  const load = () => {
    const parsed = JSON.parse(storage.getItem(NAME) ?? "null");
    images.restore(parsed);
    return parsed?.state.draftsByThreadKey.thread.attachments.map(
      ({ dataUrl }: { dataUrl: string }) => dataUrl,
    );
  };
  const save = (...pictures: string[]) => {
    const extracted = images.extract(draftsWith(...pictures));
    return images.write(NAME, JSON.stringify({ state: extracted.state }), extracted.images);
  };
  return { images, load, save };
}

const pictureKeys = (entries: Record<string, string>) =>
  Object.keys(entries).filter((key) => key !== NAME);

describe("composer draft image storage", () => {
  // regression: issue #1027 a crash between the two writes left text naming a missing picture
  it("never has text in storage that names a missing picture", () => {
    const { storage, entries } = makeStorage();
    const tab = openTab(storage);
    const expectWhole = () => {
      expect(
        openTab(storage)
          .load()
          ?.every((url: string) => url.startsWith("data:")) ?? true,
      ).toBe(true);
      const text = entries[NAME] ?? "";
      for (const [key] of text.matchAll(/t3code:composer-draft-image:v1:[\w-]+/g)) {
        expect(entries[key]).toBeDefined();
      }
    };
    const { setItem, removeItem } = storage;
    storage.setItem = (key, value) => {
      setItem(key, value);
      expectWhole();
    };
    storage.removeItem = (key) => {
      removeItem(key);
      expectWhole();
    };

    tab.save(picture("a"));
    tab.save(picture("b"), picture("c"));
    tab.save(picture("c"));
    expect(openTab(storage).load()).toEqual([picture("c")]);
    expect(pictureKeys(entries)).toHaveLength(1);
  });

  it("frees the old pictures first when the new ones do not fit beside them", () => {
    const { storage, entries } = makeStorage();
    const { setItem } = storage;
    storage.setItem = (key, value) => {
      const others = Object.entries(entries).filter(([other]) => other !== key);
      if (others.reduce((size, [, text]) => size + text.length, value.length) > 1000) {
        throw new Error("QuotaExceededError");
      }
      setItem(key, value);
    };
    const tab = openTab(storage);
    tab.save(picture("a".repeat(600)));
    tab.save(picture("b".repeat(600)));
    expect(openTab(storage).load()).toEqual([picture("b".repeat(600))]);
    expect(pictureKeys(entries)).toHaveLength(1);
  });

  it("puts back everything it can after a failed save, and the rest with the next one", () => {
    const { storage, entries } = makeStorage();
    const tab = openTab(storage);
    tab.save(picture("a"), picture("b"));
    const before = { ...entries };
    const { setItem } = storage;
    // No picture can be saved except "a", so the save fails and "b" cannot be put back.
    storage.setItem = (key, value) => {
      if (value.startsWith("data:") && value !== picture("a")) throw new Error("full");
      setItem(key, value);
    };
    expect(() => tab.save(picture("c"))).toThrow("full");
    expect(entries[NAME]).toBe(before[NAME]);
    expect(Object.values(entries)).toContain(picture("a"));
    expect(Object.values(entries)).not.toContain(picture("b"));

    storage.setItem = setItem;
    expect(tab.save(picture("a"), picture("b"))).toBe(true);
    expect(openTab(storage).load()).toEqual([picture("a"), picture("b")]);
  });

  it("keeps a picture another tab was saving while this one loaded, and drops leftovers", () => {
    const { storage, entries } = makeStorage();
    openTab(storage).save();
    storage.setItem("t3code:composer-draft-image:v1:leftover", picture("old"));
    const loading = openTab(storage);
    const saving = openTab(storage);
    saving.load();
    const { setItem } = storage;
    storage.setItem = (key, value) => {
      // The other tab loads after the picture is saved and before the text that names it.
      if (key === NAME) {
        storage.setItem = setItem;
        loading.load();
        loading.images.markUnused();
      }
      setItem(key, value);
    };
    saving.save(picture("new"));

    loading.load();
    loading.save(picture("new"));
    expect(openTab(storage).load()).toEqual([picture("new")]);
    expect(pictureKeys(entries)).toHaveLength(1);
  });

  it("keeps a dropped picture that another tab's newer text names", () => {
    const { storage, entries } = makeStorage();
    const tab = openTab(storage);
    tab.save(picture("a"));
    const [key] = pictureKeys(entries);
    const otherText = entries[NAME]!;
    const { setItem } = storage;
    storage.setItem = (name, value) => {
      setItem(name, value);
      if (name === NAME) setItem(NAME, otherText);
    };
    tab.save();
    expect(entries[key!]).toBe(picture("a"));
  });

  it("does not write text naming a new picture that storage has no room for", () => {
    const { storage, entries } = makeStorage();
    const tab = openTab(storage);
    tab.save(picture("a"));
    const before = { ...entries };
    const { setItem } = storage;
    const written: string[] = [];
    storage.setItem = (key, value) => {
      if (key !== NAME) throw new Error("full");
      written.push(value);
      setItem(key, value);
    };
    expect(() => tab.save(picture("a"), picture("b"))).toThrow("full");
    expect(() => tab.save(picture("b"), picture("c"))).toThrow("full");
    expect(written).toEqual([]);
    expect(entries[NAME]).toBe(before[NAME]);
  });

  it("saves a picture again when another tab dropped it since the drafts were read", () => {
    const { storage } = makeStorage();
    openTab(storage).save(picture("a"));
    const tab = openTab(storage);
    const other = openTab(storage);
    tab.load();
    other.load();
    other.save();
    tab.save(picture("a"), picture("b"));
    expect(openTab(storage).load()).toEqual([picture("a"), picture("b")]);
  });

  it("writes nothing when storage already holds the same drafts", () => {
    const { storage } = makeStorage();
    const tab = openTab(storage);
    expect(tab.save(picture("a"))).toBe(true);
    const setItem = vi.spyOn(storage, "setItem");
    expect(tab.save(picture("a"))).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
  });
});
