#!/usr/bin/env node
// Usage: node scripts/check-channels-first-palette.mjs <branch-point>

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const base = process.argv[2];
if (!base || process.argv.length !== 3) {
  console.error("Usage: node scripts/check-channels-first-palette.mjs <branch-point>");
  process.exit(2);
}

const root = fileURLToPath(new URL("..", import.meta.url));
const git = (...args) => execFileSync("git", args, {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 32 * 1024 * 1024,
});
const revision = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
const tokenFile = "ui/src/index.css";
const selector = '[data-channels-first="true"] {';
const tokenLines = new Set();
const colorRoles = "ground|surface|line|text|secondary|needs-you|running|done|failed";
const colorToken = new RegExp("^\\s*--channels-first-(?:" + colorRoles + "): #[0-9a-f]{6};$", "i");
const source = readFileSync(resolve(root, tokenFile), "utf8").split(/\r?\n/);
const tokenStart = source.indexOf(selector);
if (tokenStart !== -1) {
  for (let i = tokenStart + 1; i < source.length && source[i] !== "}"; i++) {
    if (colorToken.test(source[i])) tokenLines.add(i + 1);
  }
}

const hues = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|mauve|olive|mist|taupe";
const shade = "(?:" + hues + ")-(?:[1-9]00|50|950)";
const colorUtility = "bg|text|border(?:-[xysetrbl])?|divide(?:-[xy])?|ring(?:-offset)?|inset-ring|outline|shadow|inset-shadow|drop-shadow|accent|caret|fill|stroke|decoration|placeholder|from|via|to";
const rawPalette = new RegExp("(?<![\\w-])(?:(?:" + colorUtility + "|--color)-(?:" + shade + "|black|white)|colors\\.(?:" + hues + ")\\.(?:[1-9]00|50|950))(?![\\w-])");
const hex = /(?<![\w/#])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])/i;
const colorFunction = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|device-cmyk)\([\s_]*(?:[-+.\d]|(?:srgb(?:-linear)?|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?)[\s_])/i;
const namedColor = /(?:\b(?:color|backgroundColor|fill|stroke|stopColor|borderColor|outlineColor|caretColor|accentColor|background(?:-color)?|(?:border|outline|caret|accent|stop)-color)\s*(?::|=)\s*["'\x60]?|-\[)(?:black|white|red|green|blue|gray|grey|yellow|orange|purple|pink|rebeccapurple)\b/i;
const isStyleSource = (path) => /\.(?:css|scss|sass|less|[cm]?[jt]sx?|html|vue|svelte)$/i.test(path);

let checked = 0;
let violations = 0;
function check(path, number, line) {
  if (!isStyleSource(path) || /^\s*(?:\/\/|\/\*|\*(?:\s|\/)|<!--)/.test(line)) return;
  checked++;
  if (path === tokenFile && tokenLines.has(number)) return;

  const match = line.match(hex) ?? line.match(colorFunction) ?? line.match(rawPalette) ?? line.match(namedColor);
  if (match) {
    console.error(path + ":" + number + ": use a semantic color token in place of " + match[0]);
    violations++;
  }
}

// Compare the final working tree to the branch point, including staged changes.
// Zero context makes every new-side hunk line an added or modified line.
const patch = git("-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff",
  "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--find-renames",
  "--unified=0", "--inter-hunk-context=0", revision, "--", "ui");
let path = "";
let number = 0;
let inHunk = false;
for (const line of patch.split("\n")) {
  if (line.startsWith("diff --git ")) {
    path = "";
    inHunk = false;
  } else if (line.startsWith("@@ ")) {
    number = Number(line.match(/\+(\d+)(?:,\d+)? @@/)[1]);
    inHunk = true;
  } else if (!inHunk && line.startsWith("+++ ")) {
    path = line.slice(4).replace(/^"?b\//, "").replace(/"?\t?$/, "");
  } else if (inHunk && line.startsWith("+")) {
    check(path, number++, line.slice(1));
  }
}

for (const untracked of git("ls-files", "--others", "--exclude-standard", "-z", "--", "ui").split("\0")) {
  if (!isStyleSource(untracked)) continue;
  const lines = readFileSync(resolve(root, untracked), "utf8").split(/\r?\n/);
  lines.forEach((line, index) => check(untracked, index + 1, line));
}

console.log("Palette check against " + revision + ": " + checked + " changed UI source lines, " + violations + " violations.");
if (violations) process.exitCode = 1;
