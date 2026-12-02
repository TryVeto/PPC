import { z } from "zod";

export const SNIPPET_NAME_MAX = 60;
export const SNIPPET_TEXT_MAX = 8000;
export const SNIPPET_COUNT_MAX = 100;

export const snippetSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(SNIPPET_NAME_MAX),
  text: z.string().min(1).max(SNIPPET_TEXT_MAX).refine(text => text.trim().length > 0, "Enter snippet text"),
}).strict();

export const updateSnippetsSchema = z.object({
  revision: z.string().uuid(),
  snippets: z.array(snippetSchema).max(SNIPPET_COUNT_MAX).refine(
    snippets => new Set(snippets.map(snippet => snippet.id)).size === snippets.length,
    "Snippet IDs must be unique",
  ),
}).strict();

export type Snippet = z.infer<typeof snippetSchema>;
export type UpdateSnippets = z.infer<typeof updateSnippetsSchema>;
export type PersonalSnippets = UpdateSnippets & { userId: string };
