import type { Project, SubProject } from '../src/shared/types.ts'
import { api } from './api.ts'
import { areaName, withProject } from './logic.ts'
import { board, openArea, projectSheet, refresh } from './state.ts'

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
  // A retry on the board uses act for its refresh. A navigation during the request wins.
  if (target && projectSheet.value === target) openArea(item.id, part?.id)
}
