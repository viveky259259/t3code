/**
 * sherpa-onnx 2 skips words its lexicons lack, so numbers become words, identifiers split at their
 * joins, and short unknown words (npm, CLI) are spelled out. Self-contained, with no imports or
 * outer references: the voice worker inlines its source.
 */
export function normalizeSpeechText(text: string, known: (word: string) => boolean): string {
  const ONES = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
  ];
  const TENS = [
    "",
    "",
    "twenty",
    "thirty",
    "forty",
    "fifty",
    "sixty",
    "seventy",
    "eighty",
    "ninety",
  ];
  const digits = (value: string) =>
    value
      .split("")
      .map((digit) => ONES[Number(digit)])
      .join(" ");
  const underThousand = (value: number): string => {
    const words: string[] = [];
    if (value >= 100) {
      words.push(`${ONES[Math.floor(value / 100)]} hundred`);
      value %= 100;
    }
    if (value >= 20) {
      words.push(TENS[Math.floor(value / 10)] + (value % 10 ? ` ${ONES[value % 10]}` : ""));
    } else if (value > 0 || words.length === 0) {
      words.push(ONES[value]!);
    }
    return words.join(" ");
  };
  const number = (value: string): string => {
    // Leading zeros and very long numbers (ids, hashes) read best digit by digit.
    if ((value.length > 1 && value.startsWith("0")) || value.length > 9) return digits(value);
    let rest = Number(value);
    if (rest === 0) return "zero";
    const words: string[] = [];
    for (const [size, name] of [
      [1_000_000, "million"],
      [1_000, "thousand"],
    ] as const) {
      if (rest >= size) {
        words.push(`${underThousand(Math.floor(rest / size))} ${name}`);
        rest %= size;
      }
    }
    if (rest > 0) words.push(underThousand(rest));
    return words.join(" ");
  };
  const spell = (word: string) =>
    word
      .toLowerCase()
      .split("")
      .filter((letter) => letter >= "a" && letter <= "z")
      .join(" ");
  // Words this function writes itself are always said as they are.
  const own = new Set([
    ...ONES,
    ...TENS,
    "hundred",
    "thousand",
    "million",
    "point",
    "dot",
    "a",
    "link",
    "percent",
    "and",
    "plus",
  ]);
  const say = (word: string): string => {
    if (/^\d+$/.test(word)) return number(word);
    const lower = word.toLowerCase();
    if (known(lower) || own.has(lower)) return word;
    // camelCase, PascalCase and letter-digit joins: say each part.
    const parts = word.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])/);
    if (parts.length > 1) return parts.map(say).join(" ");
    const bare = lower.replace(/'.*$/, "");
    if (bare !== lower && known(bare)) return word;
    if (bare.length <= 5 || word === word.toUpperCase()) return spell(bare);
    return word;
  };
  return (
    text
      .replace(/https?:\/\/\S+/gi, " a link ")
      // Versions and decimals, also right after a letter as in v1.2.3.
      .replace(
        /(?<![\d.])(\d+)\.(\d+)(?:\.(\d+))?(?![\d.])/g,
        (_match, a: string, b: string, c?: string) =>
          ` ${[a, b, c]
            .filter((part): part is string => part !== undefined)
            .map(number)
            .join(" point ")} `,
      )
      .replace(/(\d)\s?%/g, "$1 percent")
      // Command flags: -rf, --force.
      .replace(/(^|\s)-{1,2}(?=[A-Za-z])/g, "$1")
      .replace(/&/g, " and ")
      .replace(/\+/g, " plus ")
      .replace(/[_/\\]+/g, " ")
      // file.ts, app.config: "dot"; a sentence's own period is followed by a space.
      .replace(/([A-Za-z0-9])\.(?=[A-Za-z0-9])/g, "$1 dot ")
      .replace(/([A-Za-z0-9])-(?=[A-Za-z0-9])/g, "$1 ")
      .replace(/[A-Za-z0-9']+/g, say)
      .replace(/\s+/g, " ")
      .trim()
  );
}
