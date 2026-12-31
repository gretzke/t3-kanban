import type { DraftContent } from './types.ts'

/** The project, the parent, the column and the priority alone make no draft. */
export function isEmptyDraft(content: DraftContent, fileCount: number): boolean {
  const { title, description, tagInput, startInput, tags } = content
  return fileCount === 0 && tags.length === 0 && [title, description, tagInput, startInput].every((text) => text.trim() === '')
}
