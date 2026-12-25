import { IconButton } from '@bottega/hub-ui/button'
import { useMediaQuery } from '@bottega/hub-ui/dom/use-media-query'
import { PanelLeft, PanelRight, X } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { taskFrameStyles } from './task-frame.styles.ts'

/** The neighbour list fits beside the document and the details from this width. */
const LIST_QUERY = '(min-width: 80rem)'

/** Whether a panel was left open, remembered for this browser. */
function usePanelOpen(panel: 'list' | 'detail') {
  const key = `hub-task-panel:${panel}`
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(key) !== 'closed'
    } catch {
      return true
    }
  })
  const toggle = () => {
    try {
      localStorage.setItem(key, open ? 'closed' : 'open')
    } catch {
      /* optional */
    }
    setOpen(!open)
  }
  return [open, toggle] as const
}

/**
 * The task as a card over the page it was opened from: neighbouring tasks, the document and its
 * details, each scrolling on its own, with the window controls beside the card.
 */
export function TaskFrame({
  list,
  documentKey,
  document,
  detail,
  onClose,
}: {
  list?: ReactNode
  /** Changes with the document shown, so the next one starts at its top. */
  documentKey?: string
  document: ReactNode
  detail: ReactNode
  onClose: () => void
}) {
  const roomForList = useMediaQuery(LIST_QUERY)
  const [listOpen, toggleList] = usePanelOpen('list')
  const [detailOpen, toggleDetail] = usePanelOpen('detail')
  const showList = Boolean(list) && roomForList && listOpen
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: a click on the backdrop closes; Escape is the dialog's
    <div
      className={taskFrameStyles({ list: showList, detail: detailOpen }).stage()}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className={taskFrameStyles({ list: showList, detail: detailOpen }).card()}>
        {showList ? (
          <nav className={taskFrameStyles({ list: showList, detail: detailOpen }).list()}>
            {list}
          </nav>
        ) : null}
        <div
          key={documentKey}
          className={taskFrameStyles({ list: showList, detail: detailOpen }).document()}
        >
          {document}
        </div>
        {detailOpen ? (
          <div className={taskFrameStyles({ list: showList, detail: detailOpen }).detail()}>
            {detail}
          </div>
        ) : null}
        <div className={taskFrameStyles({ list: showList, detail: detailOpen }).controls()}>
          <IconButton
            className={taskFrameStyles({ list: showList, detail: detailOpen }).control()}
            size="sm"
            label="Close task"
            onClick={onClose}
          >
            <X />
          </IconButton>
          {list && roomForList ? (
            <IconButton
              className={taskFrameStyles({ list: showList, detail: detailOpen }).control()}
              size="sm"
              label={listOpen ? 'Hide task list' : 'Show task list'}
              onClick={toggleList}
            >
              <PanelLeft />
            </IconButton>
          ) : null}
          <IconButton
            className={taskFrameStyles({ list: showList, detail: detailOpen }).control()}
            size="sm"
            label={detailOpen ? 'Hide details' : 'Show details'}
            onClick={toggleDetail}
          >
            <PanelRight />
          </IconButton>
        </div>
      </div>
    </div>
  )
}
