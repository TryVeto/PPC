"use client"

import * as React from "react"
import { Drawer } from "@base-ui/react/drawer"
import { Slot, Slottable } from "@radix-ui/react-slot"
import { XIcon } from "lucide-react"
import type { Dialog as LegacySheet } from "radix-ui"

import { cn } from "@/lib/utils"

type SheetSide = "top" | "right" | "bottom" | "left"
type ContentProps = React.ComponentProps<typeof LegacySheet.Content>
type DismissHandler = (details: Drawer.Root.ChangeEventDetails) => void

const swipeDirections = {
  top: "up",
  right: "right",
  bottom: "down",
  left: "left",
} as const

const SheetContext = React.createContext<{
  modal: boolean
  setSide: React.Dispatch<React.SetStateAction<SheetSide>>
  dismissHandler: React.RefObject<DismissHandler | null>
} | null>(null)

function Sheet({
  modal = true,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof LegacySheet.Root>) {
  const [side, setSide] = React.useState<SheetSide>("right")
  const dismissHandler = React.useRef<DismissHandler>(null)
  const context = React.useMemo(() => ({ modal, setSide, dismissHandler }), [modal])

  return (
    <SheetContext.Provider value={context}>
      <Drawer.Root
        {...props}
        modal={modal}
        swipeDirection={swipeDirections[side]}
        onOpenChange={(open, details) => {
          if (!open) dismissHandler.current?.(details)
          if (!details.isCanceled) onOpenChange?.(open)
        }}
      />
    </SheetContext.Provider>
  )
}

function SheetTrigger({
  asChild,
  children,
  onClick,
  ...props
}: React.ComponentProps<typeof LegacySheet.Trigger>) {
  return (
    <Drawer.Trigger
      data-slot="sheet-trigger"
      {...props}
      render={asChild ? <Slot>{children}</Slot> : undefined}
      onClick={(event) => {
        onClick?.(event)
        if (event.defaultPrevented) event.preventBaseUIHandler()
      }}
    >
      {asChild ? undefined : children}
    </Drawer.Trigger>
  )
}

function SheetClose({
  asChild,
  children,
  onClick,
  ...props
}: React.ComponentProps<typeof LegacySheet.Close>) {
  return (
    <Drawer.Close
      data-slot="sheet-close"
      {...props}
      render={asChild ? <Slot>{children}</Slot> : undefined}
      onClick={(event) => {
        onClick?.(event)
        if (event.defaultPrevented) event.preventBaseUIHandler()
      }}
    >
      {asChild ? undefined : children}
    </Drawer.Close>
  )
}

function allowAutoFocus(
  popup: HTMLDivElement | null,
  type: string,
  handler: ((event: Event) => void) | undefined,
) {
  if (!popup || !handler) return true
  popup.addEventListener(type, handler, { once: true })
  return popup.dispatchEvent(new Event(type, { cancelable: true }))
}

function SheetContent({
  asChild,
  className,
  children,
  ref,
  side = "right",
  showCloseButton = true,
  forceMount,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  onPointerDownOutside,
  onFocusOutside,
  onInteractOutside,
  ...props
}: ContentProps & {
  side?: SheetSide
  showCloseButton?: boolean
}) {
  const context = React.useContext(SheetContext)
  const popupRef = React.useRef<HTMLDivElement>(null)
  const setSide = context?.setSide
  const dismissHandler = context?.dismissHandler

  // Sheet callers specify the edge on Content, but Drawer configures swiping on Root.
  React.useLayoutEffect(() => {
    setSide?.(side)
  }, [setSide, side])

  React.useLayoutEffect(() => {
    if (!dismissHandler) return
    dismissHandler.current = (details) => {
      const { reason, event } = details
      if (reason === "escape-key") {
        onEscapeKeyDown?.(event)
        if (event.defaultPrevented) details.cancel()
      }
      if (reason === "outside-press") {
        const outsideEvent = new CustomEvent("dismissableLayer.pointerDownOutside", {
          cancelable: true,
          detail: { originalEvent: event as PointerEvent },
        })
        onPointerDownOutside?.(outsideEvent)
        onInteractOutside?.(outsideEvent)
        if (outsideEvent.defaultPrevented) details.cancel()
      }
      if (reason === "focus-out") {
        const outsideEvent = new CustomEvent("dismissableLayer.focusOutside", {
          cancelable: true,
          detail: { originalEvent: event as FocusEvent },
        })
        onFocusOutside?.(outsideEvent)
        onInteractOutside?.(outsideEvent)
        if (outsideEvent.defaultPrevented) details.cancel()
      }
    }
    return () => { dismissHandler.current = null }
  }, [dismissHandler, onEscapeKeyDown, onPointerDownOutside, onFocusOutside, onInteractOutside])

  const closeButton = showCloseButton && (
    <Drawer.Close className="ring-offset-background focus:ring-ring absolute top-4 right-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none">
      <XIcon className="size-4" />
      <span className="sr-only">Close</span>
    </Drawer.Close>
  )

  return (
    <Drawer.Portal data-slot="sheet-portal" keepMounted={forceMount}>
      {context?.modal && (
        <Drawer.Backdrop
          data-slot="sheet-overlay"
          className="sheet-backdrop fixed inset-0 z-50 bg-black/50"
          forceRender
        />
      )}
      <Drawer.Viewport>
        <Drawer.Popup
          ref={popupRef}
          render={asChild ? (
            <Slot ref={ref}>
              <Slottable>{children}</Slottable>
              {closeButton}
            </Slot>
          ) : <div ref={ref} />}
          data-slot="sheet-content"
          data-side={side}
          aria-modal={context?.modal || undefined}
          className={cn(
            "sheet-panel bg-background fixed z-50 flex flex-col gap-4 shadow-lg",
            side === "right" && "inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm",
            side === "left" && "inset-y-0 left-0 h-full w-3/4 border-r sm:max-w-sm",
            side === "top" && "inset-x-0 top-0 h-auto border-b",
            side === "bottom" && "inset-x-0 bottom-0 h-auto border-t",
            className
          )}
          initialFocus={onOpenAutoFocus ? () => allowAutoFocus(popupRef.current, "focusScope.autoFocusOnMount", onOpenAutoFocus) : true}
          finalFocus={onCloseAutoFocus ? () => allowAutoFocus(popupRef.current, "focusScope.autoFocusOnUnmount", onCloseAutoFocus) : undefined}
          {...props}
        >
          {!asChild && <>{children}{closeButton}</>}
        </Drawer.Popup>
      </Drawer.Viewport>
    </Drawer.Portal>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1.5 p-4", className)}
      {...props}
    />
  )
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  )
}

function SheetTitle({
  asChild,
  className,
  children,
  ...props
}: React.ComponentProps<typeof LegacySheet.Title>) {
  return (
    <Drawer.Title
      data-slot="sheet-title"
      className={cn("text-foreground font-semibold", className)}
      {...props}
      render={asChild ? <Slot>{children}</Slot> : undefined}
    >
      {asChild ? undefined : children}
    </Drawer.Title>
  )
}

function SheetDescription({
  asChild,
  className,
  children,
  ...props
}: React.ComponentProps<typeof LegacySheet.Description>) {
  return (
    <Drawer.Description
      data-slot="sheet-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
      render={asChild ? <Slot>{children}</Slot> : undefined}
    >
      {asChild ? undefined : children}
    </Drawer.Description>
  )
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
}
