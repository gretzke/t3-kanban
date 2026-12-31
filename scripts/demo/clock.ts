// Replaces the clock of a demo process. The seed moves it, so that each story happens at its own time.
// The server of the pictures loads this file first: the time then starts at KANBAN_DEMO_NOW and goes on from there.
const RealDate = globalThis.Date
const given = process.env.KANBAN_DEMO_NOW
const startedAt = RealDate.now()

/** The present of the demo board. */
export const DEMO_NOW = given ? RealDate.parse(given) : startedAt

let read = () => DEMO_NOW + RealDate.now() - startedAt

/** Stops the clock at this time. */
export function setTime(time: number): void {
  read = () => time
}

globalThis.Date = class extends RealDate {
  constructor(...values: unknown[]) {
    if (values.length === 0) super(read())
    else super(...(values as [number]))
  }

  static override now(): number {
    return read()
  }
} as DateConstructor
