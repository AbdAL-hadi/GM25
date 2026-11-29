export function normalizeEmailCode(value: string) {
  return value
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (char) =>
      String(char.charCodeAt(0) - (char.charCodeAt(0) >= 0x6f0 ? 0x6f0 : 0x660)),
    )
    .replace(/\s/g, "");
}
