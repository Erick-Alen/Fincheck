import { cn } from '@/app/utils/cn';
import { CrossCircledIcon } from '@radix-ui/react-icons';
import { NumericFormat } from 'react-number-format';

type InputCurrencyProps = {
  ariaLabel?: string;
  error?: string;
  value?: string | number;
  onChange?(value: string): void;
};

export const InputCurrency = ({ ariaLabel, error, onChange, value }: InputCurrencyProps) => {
  return (
    <div>
      <NumericFormat
        aria-label={ariaLabel}
        decimalSeparator=','
        thousandSeparator='.'
        className={cn(
          'w-full bg-transparent text-gray-800 dark:text-gray-100 text-[32px] font-bold tracking-[1px] outline-none',
          error && 'text-red-900 dark:text-red-400'
        )}
        value={value}
        onChange={(e) => onChange?.(e.target.value)}
      />
      {error && (
        <div className='flex gap-2 items-center mt-2 text-red-900'>
          <CrossCircledIcon />
          <span className='text-xs'>{error}</span>
        </div>
      )}
    </div>
  );
};
