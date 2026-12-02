import type { Snippet } from "@paperclipai/shared";

export function findSnippetTrigger(text: string, caret: number) {
  const start = text.lastIndexOf(";", caret - 1);
  if (caret <= 0 || start < 0 || (start > 0 && !/\s/.test(text[start - 1]))) return null;
  const query = text.slice(start + 1, caret);
  if (/[\r\n]/.test(query)) return null;
  return { start, end: caret, query };
}

function matchScore(text: string, query: string) {
  if (text.startsWith(query)) return 3;
  if (text.includes(query)) return 2;
  let offset = 0;
  for (const char of query) {
    const index = text.indexOf(char, offset);
    if (index === -1) return 0;
    offset = index + 1;
  }
  return 1;
}

export function filterSnippets(snippets: readonly Snippet[], input: string) {
  const query = input.trim().toLowerCase();
  if (!query) return snippets;
  return snippets
    .map(snippet => ({
      snippet,
      score: Math.max(matchScore(snippet.name.toLowerCase(), query) * 2, matchScore(snippet.text.toLowerCase(), query)),
    }))
    .filter(match => match.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(match => match.snippet);
}

export function replaceSnippetTrigger(value: string, range: { start: number; end: number }, text: string) {
  return { value: value.slice(0, range.start) + text + value.slice(range.end), caret: range.start + text.length };
}
