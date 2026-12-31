import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as ContextMenuPrimitive from '@radix-ui/react-context-menu';
import { CheckIcon, SubmenuIcon } from '@/lib/icons';
import type * as React from 'react';
import { cn } from '@/lib/utils';

/* One menu look for dropdowns, context menus and submenus: an opaque surface
   with a hairline ring, rows of 28 px (40 px under a finger). Rows are
   `cursor-default`: a menu row is not a link. */
export const popupClass =
  'surface-menu popup-in z-50 flex max-h-(--radix-popper-available-height) min-w-40 origin-[var(--radix-popper-transform-origin)] flex-col overflow-hidden outline-none';

/** The rows scroll inside the surface, so they fade at its ends and it does not. */
function Rows({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <div className={cn('scroll-fade min-h-0 overflow-y-auto overscroll-contain p-0.5 [--fade:8px]', className)}>{children}</div>;
}
type RowsProps = { listClassName?: string };

export const itemClass =
  "flex min-h-7 cursor-default select-none items-center gap-2 rounded-sm ps-3 pe-1.5 py-1 text-sm leading-4 text-foreground outline-none pointer-coarse:min-h-10 data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-hover [&>svg]:pointer-events-none [&>svg]:shrink-0 [&>svg:not([class*='size-'])]:size-4 [&>svg:not([class*='text-'])]:text-icon-muted data-[highlighted]:[&>svg:not([class*='text-'])]:text-icon data-[variant=destructive]:text-destructive data-[variant=destructive]:[&>svg:not([class*='text-'])]:text-current";

/** Marks a menu row that is switched on. The row itself is the control; the
 *  tick keeps its place when off, so rows do not shift. */
export function MenuCheck({ on }: { on: boolean }) {
  return <CheckIcon className={cn('ms-auto size-4 text-icon', !on && 'invisible')} />;
}

export const labelClass = 'flex min-h-7 items-center ps-3 pe-1.5 text-2xs font-medium text-faint';
export const separatorClass = '-mx-0.5 my-1 h-px bg-border-muted';

type ItemVariant = 'default' | 'destructive';

export const Menu = DropdownMenu.Root;
export const MenuTrigger = DropdownMenu.Trigger;

export function MenuPopup({ className, listClassName, children, sideOffset = 4, ...props }: DropdownMenu.DropdownMenuContentProps & RowsProps) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content sideOffset={sideOffset} className={cn(popupClass, className)} {...props}>
        <Rows className={listClassName}>{children}</Rows>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  );
}

export function MenuItem({
  className,
  variant = 'default',
  ...props
}: DropdownMenu.DropdownMenuItemProps & { variant?: ItemVariant }) {
  return <DropdownMenu.Item data-variant={variant} className={cn(itemClass, className)} {...props} />;
}

export function MenuLabel({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn(labelClass, className)} {...props} />;
}

export function MenuSeparator({ className, ...props }: DropdownMenu.DropdownMenuSeparatorProps) {
  return <DropdownMenu.Separator className={cn(separatorClass, className)} {...props} />;
}

/** Right-aligned keyboard hint inside a menu row. */
export function MenuShortcut({ className, ...props }: React.HTMLAttributes<HTMLElement>) {
  return (
    <kbd
      className={cn('ms-auto me-1.5 ps-4 font-sans text-2xs font-medium text-faint', className)}
      {...props}
    />
  );
}

export const MenuSub = DropdownMenu.Sub;

export function MenuSubTrigger({ className, children, ...props }: DropdownMenu.DropdownMenuSubTriggerProps) {
  return (
    <DropdownMenu.SubTrigger className={cn(itemClass, 'data-[state=open]:bg-hover', className)} {...props}>
      {children}
      <SubmenuIcon className="ms-auto" />
    </DropdownMenu.SubTrigger>
  );
}

/** A submenu opens beside its parent with a gap between the two, never over
 *  it: the offset clears the parent's own padding and border, and the small
 *  lift lines the first row up with the row it opened from. */
const SUB_SIDE_OFFSET = 6;
const SUB_ALIGN_OFFSET = -2;

export function MenuSubPopup({
  className,
  children,
  sideOffset = SUB_SIDE_OFFSET,
  alignOffset = SUB_ALIGN_OFFSET,
  ...props
}: DropdownMenu.DropdownMenuSubContentProps) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.SubContent
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={8}
        className={cn(popupClass, className)}
        {...props}
      >
        <Rows>{children}</Rows>
      </DropdownMenu.SubContent>
    </DropdownMenu.Portal>
  );
}

/* Context-menu flavor with identical chrome */
export const ContextMenu = ContextMenuPrimitive.Root;
export const ContextMenuTrigger = ContextMenuPrimitive.Trigger;

export function ContextMenuPopup({ className, children, ...props }: ContextMenuPrimitive.ContextMenuContentProps) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content collisionPadding={8} className={cn(popupClass, className)} {...props}>
        <Rows>{children}</Rows>
      </ContextMenuPrimitive.Content>
    </ContextMenuPrimitive.Portal>
  );
}

export function ContextMenuItem({
  className,
  variant = 'default',
  ...props
}: ContextMenuPrimitive.ContextMenuItemProps & { variant?: ItemVariant }) {
  return <ContextMenuPrimitive.Item data-variant={variant} className={cn(itemClass, className)} {...props} />;
}

export function ContextMenuLabel({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn(labelClass, className)} {...props} />;
}

export function ContextMenuSeparator({ className, ...props }: ContextMenuPrimitive.ContextMenuSeparatorProps) {
  return <ContextMenuPrimitive.Separator className={cn(separatorClass, className)} {...props} />;
}

export const ContextMenuSub = ContextMenuPrimitive.Sub;

export function ContextMenuSubTrigger({
  className,
  children,
  ...props
}: ContextMenuPrimitive.ContextMenuSubTriggerProps) {
  return (
    <ContextMenuPrimitive.SubTrigger className={cn(itemClass, 'data-[state=open]:bg-hover', className)} {...props}>
      {children}
      <SubmenuIcon className="ms-auto" />
    </ContextMenuPrimitive.SubTrigger>
  );
}

export function ContextMenuSubPopup({
  className,
  children,
  sideOffset = SUB_SIDE_OFFSET,
  alignOffset = SUB_ALIGN_OFFSET,
  ...props
}: ContextMenuPrimitive.ContextMenuSubContentProps) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.SubContent
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={8}
        className={cn(popupClass, className)}
        {...props}
      >
        <Rows>{children}</Rows>
      </ContextMenuPrimitive.SubContent>
    </ContextMenuPrimitive.Portal>
  );
}
