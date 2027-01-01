import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chatTitle } from '../src/server/chat-orders.ts'
import { DEMO } from './harness.ts'
import { ScheduleApp } from './schedule-app.ts'

test('only the project title is shortened to fit the orchestrator name', async (t) => {
  const { app } = await ScheduleApp.open(t)
  const title = (project: string, name: string | null = null) => {
    app.db.run('UPDATE projects SET title = ? WHERE id = ?', project, DEMO)
    return chatTitle(app, { projectId: DEMO, name })
  }
  const part = 'W'.repeat(60)
  assert.equal(title('A'.repeat(300)), 'A'.repeat(187) + ' orchestrator')
  assert.equal(title('A'.repeat(300), part), 'A'.repeat(126) + ' ' + part + ' orchestrator')
  assert.equal(title('A'.repeat(186) + '😀'), 'A'.repeat(186) + ' orchestrator')
  assert.equal(title(' - -Demo'), 'Demo orchestrator')
  assert.equal(title('---'), 'orchestrator')
  assert.equal(title('---', 'Web'), 'Web orchestrator')
  assert.equal(title('Größe "A" $(x)'), 'Größe "A" $(x) orchestrator')
})
