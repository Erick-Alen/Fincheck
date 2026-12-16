import { CrossCircledIcon, EyeClosedIcon, EyeOpenIcon } from '@radix-ui/react-icons';
import { ComponentProps, forwardRef, useState } from 'react';
import { cn } from '../../app/utils/cn';

interface InputProps extends ComponentProps<'input'> {
  name: string;
  error?: string;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(
  ({ placeholder, name, id, error, className, type, ...props }, ref) => {
    const inputId = id ?? name;
    const isPassword = type === 'password';
    const [showPassword, setShowPassword] = useState(false);
    const resolvedType = isPassword && showPassword ? 'text' : type;

    return (
      <div>
        <div className='relative'>
          <input
            {...props}
            ref={ref}
            type={resolvedType}
            name={name}
            id={inputId}
            className={cn(
              'w-full bg-white dark:bg-gray-900 rounded-lg border border-gray-500 dark:border-gray-700 text-gray-800 dark:text-gray-100 px-3 h-[52px] pt-4 peer placeholder-shown:pt-0 focus:outline-slate-600 dark:focus:outline-teal-500 transition-all',
              isPassword && 'pr-10',
              error && '!border-red-900 ! focus: !outline-red-900',
              className
            )}
            placeholder=' '
          />
          <label
            id={inputId}
            htmlFor={name}
            className='absolute left-[13px] text-xs top-2 pointer-events-none text-gray-700 dark:text-gray-400 peer-placeholder-shown:text-base peer-placeholder-shown:top-3.5 transition-all'
          >
            {placeholder}
          </label>
          {isPassword && (
            <button
              type='button'
              onClick={() => setShowPassword(previous => !previous)}
              aria-label={showPassword ? `Hide ${placeholder ?? name}` : `Show ${placeholder ?? name}`}
              aria-pressed={showPassword}
              className='absolute right-3 top-1/2 -translate-y-1/2 text-gray-600 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200 p-1 rounded focus:outline-slate-600'
            >
              {showPassword ? <EyeClosedIcon className='w-5 h-5' /> : <EyeOpenIcon className='w-5 h-5' />}
            </button>
          )}
        </div>
        {error && (
          <div className='flex gap-2 items-center mt-2 text-red-900 dark:text-red-400'>
            <CrossCircledIcon />
            <span className='text-xs'>{error}</span>
          </div>
        )}
      </div>
    );
  }
);
