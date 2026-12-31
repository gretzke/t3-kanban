import { barColors, themeHead, themeStyle, type BoardTheme } from '../src/shared/theme.ts'

/** Shows a new theme without a reload. The server put the first one into the page. */
export function applyTheme(theme: BoardTheme, head: HTMLElement = document.head) {
  const old = [...head.querySelectorAll('[data-theme]')]
  const style = old.find((element) => element.matches('style'))
  const colors = old.filter((element) => element !== style).map((element) => element.getAttribute('content'))
  if (style?.textContent === themeStyle(theme) && colors.join() === barColors(theme).join()) return
  // The new elements come first, so that the page is never without colors.
  head.insertAdjacentHTML('beforeend', themeHead(theme))
  old.forEach((element) => element.remove())
}
