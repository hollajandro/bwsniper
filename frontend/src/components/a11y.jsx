import { useEffect, useEffectEvent, useRef } from 'react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

const dialogStack = []
let previousBodyOverflow = ''

function focusableIn(dialog) {
  return Array.from(dialog.querySelectorAll(FOCUSABLE_SELECTOR))
    .filter(node => !node.closest('[hidden], [aria-hidden="true"], [inert]'))
}

export function useDialogFocus(active, onClose) {
  const dialogRef = useRef(null)
  const closeDialog = useEffectEvent(() => onClose?.())

  useEffect(() => {
    const dialog = dialogRef.current
    if (!active || !dialog) return undefined

    const entry = { dialog, previousFocus: document.activeElement }
    if (dialogStack.length === 0) {
      previousBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    // React can mount nested effects before their parent.
    const childIndex = dialogStack.findIndex(other => dialog.contains(other.dialog))
    if (childIndex === -1) dialogStack.push(entry)
    else dialogStack.splice(childIndex, 0, entry)
    if (dialogStack.at(-1) === entry) (focusableIn(dialog)[0] || dialog).focus()

    function handleKeyDown(event) {
      if (dialogStack.at(-1) !== entry || event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeDialog()
        return
      }

      if (event.key !== 'Tab') return

      const focusable = focusableIn(dialog)
      if (!focusable.length) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!focusable.includes(document.activeElement)) {
        event.preventDefault()
        const target = event.shiftKey ? last : first
        target.focus()
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', handleKeyDown)

    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      const wasTop = dialogStack.at(-1) === entry
      dialogStack.splice(dialogStack.indexOf(entry), 1)
      const top = dialogStack.at(-1)
      if (!top) document.body.style.overflow = previousBodyOverflow
      if (!wasTop) return
      if (entry.previousFocus?.isConnected && (!top || top.dialog.contains(entry.previousFocus))) {
        entry.previousFocus.focus()
      } else if (top) {
        const target = focusableIn(top.dialog)[0] || top.dialog
        target.focus()
      }
    }
  }, [active])

  return dialogRef
}

export function DialogPanel({ active = true, labelledBy, onClose, className, children, ...props }) {
  const dialogRef = useDialogFocus(active, onClose)

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      tabIndex={-1}
      className={className}
      {...props}
    >
      {children}
    </div>
  )
}

export function activateOnEnterOrSpace(handler) {
  return event => {
    if (event.defaultPrevented || event.currentTarget !== event.target) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    handler(event)
  }
}
