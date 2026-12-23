/** A new browser tab, held until its address is known. Null when the browser blocked it. */
export function reserveBrowserTab() {
  // `noopener` makes open() return null even on success, so open a blank tab to detect a
  // blocked pop-up, then navigate it through a `noreferrer` link to keep our origin private.
  const tab = window.open("", "_blank");
  if (!tab) return null;
  tab.opener = null;
  return {
    navigate: (url: string) => {
      const link = tab.document.createElement("a");
      link.href = url;
      link.rel = "noreferrer";
      tab.document.body.append(link);
      link.click();
    },
    close: () => tab.close(),
  };
}
