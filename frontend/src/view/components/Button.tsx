import { forwardRef } from 'react';
import type { ComponentProps } from 'react';
import { cn } from '../../app/utils/cn';
import { Spinner } from './Spinner';

interface ButtonProps extends ComponentProps<'button'> {
  isPending?: boolean;
  variant?: 'danger' | 'ghost';
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  className,
  isPending,
  disabled,
  children,
  variant,
  ...props
}, ref) {
  return (
    <button
      {...props}
      ref={ref}
      disabled={disabled || isPending}
      className={cn(
        'bg-teal-900 hover:bg-teal-800 text-white disabled:bg-gray-100 dark:disabled:bg-gray-800 disabled:text-gray-400 dark:disabled:text-gray-500 font-medium rounded-2xl px-6 h-12 active:bg-teal-950 transition-all flex items-center justify-center',
        variant === 'danger' && 'bg-red-800 hover:bg-red-700 active:bg-red-900',
        variant === 'ghost' &&
          'border border-black dark:border-gray-600 text-gray-800 dark:text-gray-200 bg-slate-100 dark:bg-gray-800 hover:bg-slate-50 dark:hover:bg-gray-700 active:bg-slate-200 active:text-black dark:active:text-white',
        className
      )}
    >
      {!isPending && children}
      {isPending && <Spinner danger={variant === 'danger'} />}
    </button>
  );
});
