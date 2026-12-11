export const DEFAULT_SIDEBAR_WIDTH=280
export const MIN_SIDEBAR_WIDTH=220
export const MAX_SIDEBAR_WIDTH=560
export const MIN_MAIN_WIDTH=540

export function storedSidebarWidth(value:unknown):number {
  return typeof value==='number' && Number.isFinite(value)?Math.max(MIN_SIDEBAR_WIDTH,Math.min(MAX_SIDEBAR_WIDTH,Math.round(value))):DEFAULT_SIDEBAR_WIDTH
}
export function maximumSidebarWidth(viewport:number):number {
  const width=Number.isFinite(viewport)?viewport:1320
  return Math.max(MIN_SIDEBAR_WIDTH,Math.min(MAX_SIDEBAR_WIDTH,width-MIN_MAIN_WIDTH))
}
export function effectiveSidebarWidth(value:unknown,viewport:number):number {
  return Math.min(storedSidebarWidth(value),maximumSidebarWidth(viewport))
}
export function draggedSidebarWidth(startWidth:number,startX:number,currentX:number,viewport:number):number {
  const delta=Number.isFinite(startX) && Number.isFinite(currentX)?currentX-startX:0
  return effectiveSidebarWidth(storedSidebarWidth(startWidth)+delta,viewport)
}
