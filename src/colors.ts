// Pure color helpers: hex parsing, HSL conversion and global hue/saturation/lightness shifts.
import type { Adjust } from './protocol.ts'

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
/** Orca terminal themes only accept #rgb and #rrggbb (no alpha). */
const OPAQUE_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.trim())
}

export function isOpaqueHexColor(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_HEX_COLOR_RE.test(value.trim())
}

/** Expands #rgb / #rgba to #rrggbb / #rrggbbaa, lowercased. */
export function normalizeHex(value: string): string {
  const hex = value.trim().toLowerCase()
  if (hex.length === 4 || hex.length === 5) {
    return '#' + hex.slice(1).split('').map((digit) => digit + digit).join('')
  }
  return hex
}

type Rgb = { r: number; g: number; b: number; alpha: string }

function parseHex(value: string): Rgb {
  const hex = normalizeHex(value)
  return {
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
    alpha: hex.slice(7)
  }
}

function toHex({ r, g, b, alpha }: Rgb): string {
  const byte = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0')
  return `#${byte(r)}${byte(g)}${byte(b)}${alpha}`
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255
  g /= 255
  b /= 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  h *= 60
  return [h, s, l]
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s
  const hp = (((h % 360) + 360) % 360) / 60
  const x = c * (1 - Math.abs((hp % 2) - 1))
  const [r1, g1, b1] =
    hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x]
  const m = l - c / 2
  return [(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255]
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n))

/**
 * Shifts a hex color: hue in degrees (-180..180), saturation and lightness in percent points
 * (-100..100), relative so pure black/white stay usable. Non-hex values pass through unchanged.
 */
export function shiftColor(value: string, adjust: Adjust): string {
  if (!isHexColor(value)) return value
  if (adjust.hue === 0 && adjust.saturation === 0 && adjust.lightness === 0) return normalizeHex(value)
  const rgb = parseHex(value)
  const [h, s, l] = rgbToHsl(rgb.r, rgb.g, rgb.b)
  const ds = adjust.saturation / 100
  const dl = adjust.lightness / 100
  const s2 = clamp01(ds >= 0 ? s + (1 - s) * ds : s * (1 + ds))
  const l2 = clamp01(dl >= 0 ? l + (1 - l) * dl : l * (1 + dl))
  const [r, g, b] = hslToRgb(h + adjust.hue, s2, l2)
  return toHex({ r, g, b, alpha: rgb.alpha })
}

export function shiftRecord(record: Record<string, string>, adjust: Adjust): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(record)) out[name] = shiftColor(value, adjust)
  return out
}
