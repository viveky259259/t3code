import { describe, expect, it } from "vite-plus/test";

import { normalizeSpeechText } from "./speechText.ts";

const LEXICON = new Set(
  "run test in billing changed files and tests pass failed is faster see for the docs remove cache node modules config app use hands free loop say approve or decline don't".split(
    " ",
  ),
);
const say = (text: string) => normalizeSpeechText(text, (word) => LEXICON.has(word));

describe("normalizeSpeechText", () => {
  it("spells short unknown words and keeps known ones", () => {
    expect(say("Run npm test in billing?")).toBe("Run n p m test in billing?");
  });

  it("reads numbers, versions, decimals and percentages as words", () => {
    expect(say("Changed 3 files.")).toBe("Changed three files.");
    expect(say("2 failed; v1.2.3 is 45% faster.")).toBe(
      "two failed; v one point two point three is forty five percent faster.",
    );
    expect(say("12345 and 007")).toBe(
      "twelve thousand three hundred forty five and zero zero seven",
    );
  });

  it("splits file names, paths and identifiers at their joins", () => {
    expect(say("app.config.ts and useHandsFreeLoop")).toBe(
      "app dot config dot t s and use Hands Free Loop",
    );
    expect(say("rm -rf node_modules/.cache")).toBe("r m r f node modules .cache");
  });

  it("replaces links and symbols", () => {
    expect(say("See https://example.com/x for the CLI & API docs.")).toBe(
      "See a link for the c l i and a p i docs.",
    );
  });

  it("keeps known contractions and leaves long unknown words to the voice", () => {
    expect(say("Don't remove cache")).toBe("Don't remove cache");
    expect(say("Refactoring")).toBe("Refactoring");
  });

  it("leaves text in other scripts alone", () => {
    expect(say("测试 通过")).toBe("测试 通过");
  });
});
