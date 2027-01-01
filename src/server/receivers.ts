import type { App } from './app.ts'
import { mainPart, type AreaId } from './areas.ts'
import { stateOfChat } from './chats.ts'
import type { ChatState } from './t3-db.ts'

/*
 * Who gets the messages of each area now. This is the only definition of an area that works.
 */

/** SQL: somebody ordered a chat for the area, and it is not there yet. */
const isOrdered = (project: string, subProject: string) => `EXISTS (SELECT 1 FROM chat_starts
    WHERE state IN ('requested', 'starting') AND origin <> 'due' AND project_id = ${project} AND COALESCE(sub_project_id, 0) = ${subProject})`

/** SQL: a value of the main part or of the sub-project. */
const either = (condition: string, name: string) => `CASE WHEN ${condition} THEN main_${name} ELSE sub_${name} END`

/**
 * SQL: the rows of a query, with the receivers of the area in its columns area_project_id and area_sub_project_id. All
 * new columns are null for a row without an area.
 *
 * - own_chat, own_state, own_works_chat, own_works_dispatcher: of the area itself. The state is null without a chat.
 * - own_dispatcher: the registered dispatcher of the area itself, also if it is lost.
 * - own_ordered: somebody ordered a chat for the area itself.
 * - receiving_id: the area whose chat or dispatcher gets the tickets and the answers of this one: the area itself if it
 *   works or waits for a chat, else the main part, which is null.
 * - to_state, to_works_chat, to_works_dispatcher, to_ordered: of this receiving area.
 * - main_works_chat, main_works_dispatcher: of the main part.
 * - area_name, area_deleted, hidden: null as the name is the main part.
 *
 * A message to a settled chat would reopen it, and that is the decision of the user. So a settled chat gets nothing,
 * and its dispatcher neither. A dispatcher works on if its chat is gone. But a sub-project whose dispatcher is lost too
 * has nobody, and then the main part gets its messages. While the board starts a chat that somebody ordered, the
 * messages of the area wait for it. A sign-in request goes to a working chat instead.
 *
 * It joins each table by its key, so that one message needs no list of all areas.
 */
export const withReceivers = (source: string) => `
  SELECT *,
    ${either('receiving_id IS NULL', 'state')} AS to_state,
    ${either('receiving_id IS NULL', 'works_chat')} AS to_works_chat,
    ${either('receiving_id IS NULL', 'works_dispatcher')} AS to_works_dispatcher,
    ${either('receiving_id IS NULL', 'ordered')} AS to_ordered
  FROM (SELECT *,
      ${either('area_sub_project_id IS NULL', 'chat')} AS own_chat,
      ${either('area_sub_project_id IS NULL', 'state')} AS own_state,
      ${either('area_sub_project_id IS NULL', 'works_chat')} AS own_works_chat,
      ${either('area_sub_project_id IS NULL', 'works_dispatcher')} AS own_works_dispatcher,
      ${either('area_sub_project_id IS NULL', 'dispatcher')} AS own_dispatcher,
      ${either('area_sub_project_id IS NULL', 'ordered')} AS own_ordered,
      CASE WHEN sub_ordered OR sub_works_chat IS NOT NULL OR sub_works_dispatcher IS NOT NULL
        THEN area_sub_project_id END AS receiving_id
    FROM (SELECT *,
        CASE WHEN main_state = 'live' AND NOT main_ordered THEN main_chat END AS main_works_chat,
        CASE WHEN main_state IS NOT 'settled' AND NOT main_ordered THEN main_dispatcher END AS main_works_dispatcher,
        CASE WHEN sub_state = 'live' AND NOT sub_ordered THEN sub_chat END AS sub_works_chat,
        CASE WHEN sub_state IS NOT 'settled' AND NOT sub_ordered AND (sub_state IS 'live' OR EXISTS (
            SELECT 1 FROM dispatchers WHERE thread_id = sub_dispatcher AND (lost_reason IS NULL OR lost_reason = 'handed_over')))
          THEN sub_dispatcher END AS sub_works_dispatcher
      FROM (SELECT source.*, main.hidden, part.name AS area_name, part.deleted_at IS NOT NULL AS area_deleted,
          main.orchestrator_thread_id AS main_chat, main.dispatcher_thread_id AS main_dispatcher,
          ${stateOfChat('main.orchestrator_thread_id')} AS main_state,
          ${isOrdered('main.id', '0')} AS main_ordered,
          part.orchestrator_thread_id AS sub_chat, part.dispatcher_thread_id AS sub_dispatcher,
          ${stateOfChat('part.orchestrator_thread_id')} AS sub_state,
          ${isOrdered('part.project_id', 'part.id')} AS sub_ordered
        FROM (${source}) source
          LEFT JOIN projects main ON main.id = area_project_id
          LEFT JOIN sub_projects part ON part.id = area_sub_project_id)))`

const ONE_AREA = 'SELECT :project AS area_project_id, :area AS area_sub_project_id'
const RECEIVING = `SELECT receiving_id AS id FROM (${withReceivers(ONE_AREA)})`

/** A chat that can ask the user, even if a dispatcher gets its tickets. */
export function workingChat(app: App, area: AreaId): { area: AreaId; chat: string } | null {
  const row = app.db.get<{ own_works_chat: string | null; main_works_chat: string | null }>(
    `SELECT own_works_chat, main_works_chat FROM (${withReceivers(ONE_AREA)}) WHERE hidden = 0`,
    { project: area.projectId, area: area.subProjectId },
  )
  if (row?.own_works_chat) return { area, chat: row.own_works_chat }
  return row?.main_works_chat ? { area: mainPart(area.projectId), chat: row.main_works_chat } : null
}

/** The area whose chat or dispatcher gets the tickets of this one now. Null is the main part. */
export function receivingArea(app: App, { projectId, subProjectId }: AreaId): number | null {
  if (subProjectId === null) return null
  return app.db.get<{ id: number | null }>(RECEIVING, { project: projectId, area: subProjectId })!.id
}

/** Why all messages of an area wait, also the ones to its dispatcher: somebody ordered a chat for it, or its chat is settled. */
export function ownChatOf(app: App, { projectId, subProjectId }: AreaId): { state: ChatState | null; isOrdered: boolean } {
  const { state, ordered } = app.db.get<{ state: ChatState | null; ordered: number }>(
    `SELECT own_state AS state, own_ordered AS ordered FROM (${withReceivers(ONE_AREA)})`,
    { project: projectId, area: subProjectId },
  )!
  return { state, isOrdered: ordered === 1 }
}
