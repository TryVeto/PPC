import { randomInt, randomUUID } from "node:crypto";
import { canvasCardLink, type CanvasAdd, type CanvasElement } from "@paperclipai/shared";

type Bounds = Pick<CanvasElement, "x" | "y" | "width" | "height">;
type Author = { agentId: string; agentName: string } | null;

const gap = 36;
const padding = 24;
const noteWidth = 256;
const fontSize = 16;
const lineHeight = 1.25;
const cardSize = { width: 300, height: 120 };

function bounds(element: CanvasElement): Bounds {
  let { x, y, width, height } = element;
  if (Array.isArray(element.points)) {
    let left = 0, top = 0, right = 0, bottom = 0;
    for (const point of element.points) {
      if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) continue;
      left = Math.min(left, point[0]);
      top = Math.min(top, point[1]);
      right = Math.max(right, point[0]);
      bottom = Math.max(bottom, point[1]);
    }
    x += left;
    y += top;
    width = Math.max(width, right - left);
    height = Math.max(height, bottom - top);
  }
  const angle = element.angle ?? 0;
  const rotatedWidth = Math.abs(Math.cos(angle) * width) + Math.abs(Math.sin(angle) * height);
  const rotatedHeight = Math.abs(Math.sin(angle) * width) + Math.abs(Math.cos(angle) * height);
  return { x: x + (width - rotatedWidth) / 2, y: y + (height - rotatedHeight) / 2, width: rotatedWidth, height: rotatedHeight };
}

function place(existing: readonly CanvasElement[], size: Pick<Bounds, "width" | "height">, nearElementId?: string) {
  const occupied = existing.filter(element => !element.isDeleted).map(element => ({
    ...bounds(element),
    id: element.id,
    margin: gap + (element.type === "frame" ? padding : 0),
  }));
  const anchor = occupied.find(element => element.id === nearElementId);
  const x = anchor ? anchor.x + anchor.width + gap : 0;
  let candidate = { ...size, x, y: anchor?.y ?? 0 };
  // Sweep down a single column. Each obstacle can affect this search once.
  const obstacles = occupied.filter(other =>
    candidate.x < other.x + other.width + other.margin && candidate.x + candidate.width + other.margin > other.x)
    .sort((a, b) => a.y - a.margin - (b.y - b.margin));
  for (const other of obstacles) {
    if (candidate.y + candidate.height <= other.y - other.margin) break;
    const bottom = other.y + other.height + other.margin;
    if (candidate.y < bottom) candidate = { ...candidate, y: bottom };
  }
  return candidate;
}

function base(type: string, geometry: Bounds, author: Author, data: Record<string, unknown> = {}): CanvasElement {
  return {
    ...geometry, id: randomUUID(), type, angle: 0, strokeColor: "#343a40", backgroundColor: "transparent",
    fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 0, opacity: 100,
    seed: randomInt(2 ** 31), version: 1, versionNonce: randomInt(2 ** 31), index: null,
    isDeleted: false, groupIds: [], frameId: null, roundness: null, boundElements: null,
    updated: Date.now(), link: null, locked: false, customData: { ...data, ...author },
  };
}

function wrap(text: string, columns: number) {
  return text.split("\n").flatMap(paragraph => {
    const lines: string[] = [];
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const chunks = Array.from(word);
      if (line && Array.from(line).length + chunks.length + 1 > columns) {
        lines.push(line);
        line = "";
      }
      while (chunks.length > columns) lines.push(chunks.splice(0, columns).join(""));
      if (chunks.length) line += (line ? " " : "") + chunks.join("");
    }
    return [...lines, line].join("\n");
  }).join("\n");
}

function textElement(text: string, originalText: string, geometry: Bounds, author: Author, role: string, size = fontSize) {
  return {
    ...base("text", geometry, author, { canvasRole: role }),
    text, originalText, fontSize: size, fontFamily: 3, textAlign: "left", verticalAlign: "top",
    containerId: null, autoResize: false, lineHeight,
  };
}

function noteBlock(originalText: string, author: Author) {
  const text = wrap(originalText, 22);
  const textHeight = text.split("\n").length * fontSize * lineHeight;
  const height = Math.max(104, textHeight + (author ? 54 : 32));
  const textWidth = noteWidth - 32;
  const size = { width: noteWidth, height };
  return { size, elementsAt(x: number, y: number, frameId: string | null = null) {
    const groupIds = [randomUUID()];
    const elements = [
      { ...base("rectangle", { x, y, ...size }, author, { canvasRole: "note-background" }), backgroundColor: "#fff3bf" },
      textElement(text, originalText, { x: x + 16, y: y + 16, width: textWidth, height: textHeight }, author, "note"),
    ];
    if (author) {
      const name = Array.from(author.agentName).slice(0, 26).join("");
      elements.push(textElement(name, name, { x: x + 16, y: y + height - 30, width: textWidth, height: 15 }, author, "label", 12));
    }
    return elements.map(element => ({ ...element, groupIds, frameId }));
  } };
}

export function placeCanvasContent(existing: readonly CanvasElement[], input: CanvasAdd, author: Author) {
  const { content, nearElementId } = input;
  if (content.type === "card") {
    const geometry = place(existing, cardSize, nearElementId);
    return [{ ...base("embeddable", geometry, author, { canvasCard: content.card }), link: canvasCardLink }];
  }
  if (content.type === "note") {
    const note = noteBlock(content.text, author);
    const { x, y } = place(existing, note.size, nearElementId);
    return note.elementsAt(x, y);
  }

  const notes = content.notes.map(text => noteBlock(text, author));
  const columns = Math.min(3, notes.length);
  const rows: (typeof notes)[] = [];
  for (let index = 0; index < notes.length; index += columns) rows.push(notes.slice(index, index + columns));
  const rowHeights = rows.map(row => Math.max(...row.map(note => note.size.height)));
  const size = {
    width: padding * 2 + columns * noteWidth + (columns - 1) * padding,
    height: padding * (rows.length + 1) + rowHeights.reduce((total, height) => total + height, 0),
  };
  const geometry = place(existing, size, nearElementId);
  const frame = { ...base("frame", geometry, author), name: author ? `${content.title} · ${author.agentName}` : content.title };
  let y = frame.y + padding;
  const children = rows.flatMap((row, index) => {
    const elements = row.flatMap((note, column) => note.elementsAt(frame.x + padding + column * (noteWidth + padding), y, frame.id));
    y += rowHeights[index]! + padding;
    return elements;
  });
  // Excalidraw orders a frame after its children in the scene.
  return [...children, frame];
}
