const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Take whole visible characters, including joined emoji and accented letters. */
export function takeGraphemes(value: string, limit: number): string {
  let count = 0;
  for (const { index } of segmenter.segment(value)) {
    if (count === limit) return value.slice(0, index);
    count += 1;
  }
  return value;
}

export function deriveInitials(name: string): string {
  const [first, ...rest] = name.trim().split(/\s+/);
  const last = rest.at(-1);
  const initials = last
    ? takeGraphemes(first, 1) + takeGraphemes(last, 1)
    : takeGraphemes(first, 2);
  return takeGraphemes(initials.toUpperCase(), 2);
}
