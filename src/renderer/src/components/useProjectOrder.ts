import { useRef, useState, type DragEvent, type HTMLAttributes, type KeyboardEvent } from 'react'
import type { ApexProject } from '../../../shared/projects'
import { api, toast } from '../store'

export const PROJECT_DRAG_TYPE = 'application/x-apex-project'
type Placement = 'before' | 'after'

/**
 * Projects reorder by dragging their heading onto another one, or with Alt+Up/Down on the project's
 * button. The stored list is the display order; the main process saves it and sends it back.
 */
export function useProjectOrder(projects: readonly ApexProject[]) {
  const source = useRef<string | null>(null)
  const [dragged, setDragged] = useState<string | null>(null)
  const [over, setOver] = useState<{ id: string; placement: Placement } | null>(null)
  const reset = (): void => { source.current = null; setDragged(null); setOver(null) }
  const move = (id: string, targetId: string, placement: Placement): void => {
    if (id === targetId) { return }
    void api.moveProject(id, targetId, placement).catch((error: unknown) => toast(error instanceof Error ? error.message : String(error)))
  }
  const placementAt = (event: DragEvent<HTMLElement>): Placement => {
    const bounds = event.currentTarget.getBoundingClientRect()
    return event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after'
  }

  return (project: ApexProject): { heading: HTMLAttributes<HTMLDivElement> & { draggable: boolean }; onKeyDown: (event: KeyboardEvent<HTMLElement>) => void } => ({
    heading: {
      className: `project-nav-heading${dragged === project.id ? ' dragging' : ''}${over?.id === project.id ? ` drop-${over.placement}` : ''}`,
      draggable: projects.length > 1,
      onDragStart: event => {
        if ((event.target as HTMLElement).closest('.icon-button')) { event.preventDefault(); return }
        source.current = project.id
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData(PROJECT_DRAG_TYPE, project.id)
        setDragged(project.id)
      },
      onDragEnd: reset,
      onDragOver: event => {
        if (!source.current || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) { return }
        event.preventDefault()
        if (source.current === project.id) { event.dataTransfer.dropEffect = 'none'; setOver(null); return }
        event.dataTransfer.dropEffect = 'move'
        const placement = placementAt(event)
        setOver(old => old?.id === project.id && old.placement === placement ? old : { id: project.id, placement })
      },
      onDragLeave: event => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) { return }
        setOver(old => old?.id === project.id ? null : old)
      },
      onDrop: event => {
        const id = source.current
        if (!id || event.dataTransfer.getData(PROJECT_DRAG_TYPE) !== id) { return }
        event.preventDefault()
        const placement = placementAt(event)
        reset()
        move(id, project.id, placement)
      }
    },
    onKeyDown: event => {
      if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) { return }
      const index = projects.findIndex(item => item.id === project.id)
      const adjacent = projects[event.key === 'ArrowUp' ? index - 1 : index + 1]
      if (!adjacent) { return }
      event.preventDefault()
      move(project.id, adjacent.id, event.key === 'ArrowUp' ? 'before' : 'after')
    }
  })
}
