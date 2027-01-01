import type { Project, SubProject } from '../src/shared/types.ts'
import { api } from './api.ts'
import { areaName, withProject } from './logic.ts'
import { board, focusChat, openArea, path, project, projectSheet, refresh, subProject } from './state.ts'

export async function launch(item: Project, part?: SubProject) {
  const target = projectSheet.value
  if (!confirm('Launch an orchestrator with full access for ' + areaName(item, part) + '?')) return
  let answer
  try {
    answer = await api.startChat(item.id, part?.id)
  } catch (error) {
    // A lost response can still have created the order.
    void refresh()
    throw error
  }
  if (board.value) board.value = withProject(board.value, answer, item, part?.id)
  if (projectSheet.value !== target) return
  if (target) return openArea(item.id, part?.id)
  // A retry replaces the focused button. Only move focus on the board that requested it.
  if (path.value === '/' && project.value === item.id && subProject.value?.id === part?.id) focusChat.value = true
}
