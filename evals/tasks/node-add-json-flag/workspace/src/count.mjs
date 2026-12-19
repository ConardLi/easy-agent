// Lines are newline characters, words are runs of non-whitespace, chars are UTF-16 code units.
export function countText(text) {
  return {
    lines: text.split("\n").length - 1,
    words: text.split(/\s+/).filter(Boolean).length,
    chars: text.length,
  };
}
