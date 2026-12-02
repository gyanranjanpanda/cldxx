// Read concrete document requirements before asking a model to plan pages.
// The LLM can write the content, but it must not decide whether "two pages"
// means a two-page document or a twelve-page article about two-page documents.

const NUMBER = { one: 1, two: 2, three: 3 };
const pageNumber = (value) => NUMBER[value?.toLowerCase()] ?? Number(value);
const WORD = "(?:one|two|three|[1-9][0-9]?)";

export function requestedPageLimit(topic) {
  const text = String(topic || "").toLowerCase().replace(/[\u2010-\u2015]/g, "-");
  const range = text.match(new RegExp(`\\b(${WORD})\\s*(?:or|to|-)\\s*(${WORD})\\s*[- ]?pages?\\b`));
  if (range) return Math.max(pageNumber(range[1]), pageNumber(range[2]));

  const single = text.match(new RegExp(`\\b(${WORD})\\s*[- ]?pages?\\b`));
  if (single) return pageNumber(single[1]);
  return null;
}

export function documentRequest(topic, format = "pdf") {
  const text = String(topic || "");
  const resume = /\b(?:create|make|generate|write|draft|build|prepare)\b[\s\S]{0,100}\b(?:resume|curriculum vitae|cv)\b/i.test(text) &&
    !/\b(?:how to|guide to|compare|difference between)\b/i.test(text);
  const maxPages = format === "pdf" ? requestedPageLimit(text) ?? (resume ? 2 : null) : null;
  return {
    kind: resume ? "resume" : "general",
    maxPages,
    compact: format === "pdf" && maxPages !== null && maxPages <= 3,
  };
}
