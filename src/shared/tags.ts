export function normalizedTag(value: string): string {
  return value.trim().replace(/^#/, '').trim().toLowerCase().replace(/\s+/g, '-')
}
