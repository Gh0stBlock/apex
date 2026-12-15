export type WorkAction = 'opinion' | 'compare' | 'replay' | 'cloud'
export interface ComparisonSide {
  accountId: string
  previewPath?: string
  id?: string
  state: string
  error?: string
}
export interface ReviewCase {
  pr: number
  expected: string
}
export interface ReviewResult extends ReviewCase {
  findings: string
  duration: number
  head: string
  suggested?: { caught: boolean; falseAlarms?: number }
}
export interface PreviewPoint {
  selector: string
  label: string
  x: number
  y: number
  width: number
  height: number
  viewportWidth: number
  viewportHeight: number
  page: string
}
export interface PreviewCapture extends PreviewPoint {
  image: string
}
export function localPreview(value: string) {
  try {
    const url = new URL(value)
    return (
      ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
  } catch {
    return false
  }
}
export interface CloudReceipt {
  state: 'submitting' | 'running' | 'completed' | 'unconfirmed' | 'failed'
  thread?: string
  url?: string
  report?: string
}
