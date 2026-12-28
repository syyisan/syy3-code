/** Every device name in lower case, with a character class for the plain digits. */
export const WINDOWS_DEVICE_PATTERNS = [
  "con",
  "prn",
  "aux",
  "nul",
  "conin$",
  "conout$",
  ...["com", "lpt"].flatMap((port) => ["[1-9]", "¹", "²", "³"].map((digit) => port + digit)),
];

const DEVICE = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *(?:[.:].*)?$/i;

/**
 * The device a file name stands for on Windows, in lower case, whatever its extension. Such a file
 * can be made through a `\\?\` path, as Node does, and then neither Git nor most programs open it.
 */
export const windowsDeviceName = (name: string): string | null =>
  DEVICE.exec(name)?.[1]?.toLowerCase() ?? null;
