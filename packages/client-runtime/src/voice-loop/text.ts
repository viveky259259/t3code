/** Lowercase, straighten quotes, drop punctuation and split into words. */
export function normalizedWords(utterance: string): string[] {
  return utterance
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .split(/[^\p{L}\p{N}']+/u)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter((word) => word.length > 0);
}

export function phrase(words: readonly string[]): string {
  return words.join(" ");
}

/** Drop leading and trailing filler words, keeping at least one word. */
export function trimFillers(
  words: readonly string[],
  leading: readonly string[],
  trailing: readonly string[],
): string[] {
  const out = [...words];
  while (out.length > 1 && leading.includes(out[0]!)) out.shift();
  while (out.length > 1 && trailing.includes(out[out.length - 1]!)) out.pop();
  return out;
}
