import assert from 'node:assert/strict'
import { test } from 'node:test'
import { viewportGaps } from '../web/device.ts'

test('the bars follow the keyboard as the visual viewport moves inside a fixed box', () => {
  const view = { height: 306, scale: 1 }
  const focus = { ...view, pageTop: 372 }
  const drag = { ...view, pageTop: 251 }
  assert.deepEqual(viewportGaps({ top: -372, bottom: 306 }, focus, 372), { pan: 372, keyboard: 0 })
  assert.deepEqual(viewportGaps({ top: -251, bottom: 427 }, drag, 251), { pan: 251, keyboard: 121 })

  // The same drag with client coordinates relative to the layout viewport.
  const box = { top: 0, bottom: 678 }
  assert.deepEqual(viewportGaps(box, { ...drag, pageTop: 351 }, 100), { pan: 251, keyboard: 121 })
  assert.deepEqual(viewportGaps(box, { ...drag, scale: 2 }, 0), { pan: 0, keyboard: 0 })
  assert.deepEqual(viewportGaps(box, { ...drag, height: 678 }, 251), { pan: 0, keyboard: 0 })
})
