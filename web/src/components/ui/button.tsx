import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';
import { cn } from '@/lib/utils';

/* One button shape for the whole app: 24, 28 or 32 px high with a 6 px corner.
   The main action of a view is the contrast button, everything beside it is
   neutral or ghost. Colour changes are instant. */
const buttonVariants = cva(
  'relative inline-flex shrink-0 cursor-default select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium text-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*="size-"])]:size-4',
  {
    defaultVariants: { size: 'default', variant: 'default' },
    variants: {
      size: {
        default: 'h-7 px-[0.6875rem] pointer-coarse:h-9',
        sm: 'h-6 rounded-sm px-[0.5625rem] pointer-coarse:h-8',
        lg: 'h-8 px-[0.9375rem] pointer-coarse:h-10',
        icon: 'size-7 pointer-coarse:size-9',
        'icon-sm': 'size-6 pointer-coarse:size-8',
        'icon-lg': 'size-8 pointer-coarse:size-10',
      },
      variant: {
        default:
          'bg-contrast bg-linear-to-b from-white/20 to-transparent text-contrast-foreground shadow-contrast dark:from-white/60',
        destructive: 'bg-destructive-soft text-destructive hover:brightness-95 dark:hover:brightness-125',
        'destructive-outline':
          'bg-(--button-neutral) text-destructive shadow-neutral hover:bg-destructive-soft',
        outline: 'bg-(--button-neutral) text-foreground shadow-neutral hover:bg-hover dark:hover:bg-pressed',
        secondary: 'bg-layer-2 text-foreground hover:bg-layer-3',
        ghost: 'text-foreground hover:bg-hover active:bg-pressed aria-expanded:bg-pressed',
        'ghost-muted':
          'text-muted-foreground [&_svg]:text-icon-muted hover:bg-hover hover:text-foreground hover:[&_svg]:text-icon active:bg-pressed aria-expanded:bg-pressed aria-expanded:text-foreground',
      },
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export function Button({ className, variant, size, type, ...props }: ButtonProps) {
  return (
    <button type={type ?? 'button'} className={cn(buttonVariants({ variant, size }), className)} {...props} />
  );
}

export { buttonVariants };
