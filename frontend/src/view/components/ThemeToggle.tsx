import type { ThemeMode } from '@/app/context/ThemeContext';
import { useTheme } from '@/app/hooks/useTheme';
import { CheckIcon, DesktopIcon, MoonIcon, SunIcon } from '@radix-ui/react-icons';
import { DropdownMenu as DDM } from './Dropdown';

const OPTIONS: Array<{ value: ThemeMode; label: string; Icon: typeof SunIcon }> = [
  { value: 'light', label: 'Light', Icon: SunIcon },
  { value: 'dark', label: 'Dark', Icon: MoonIcon },
  { value: 'system', label: 'System', Icon: DesktopIcon },
];

export function ThemeToggle() {
  const { theme, resolvedTheme, setTheme } = useTheme();
  const ActiveIcon =
    theme === 'system'
      ? DesktopIcon
      : resolvedTheme === 'dark'
        ? MoonIcon
        : SunIcon;

  return (
    <DDM.Root>
      <DDM.Trigger>
        <button
          type='button'
          aria-label='Theme'
          title={`Theme: ${theme}`}
          className='w-10 h-10 rounded-full border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 flex items-center justify-center transition-colors'
        >
          <ActiveIcon className='w-4 h-4' />
        </button>
      </DDM.Trigger>

      <DDM.PortalContent className='w-36 p-1 outline-none'>
        {OPTIONS.map(({ value, label, Icon }) => {
          const active = theme === value;
          return (
            <DDM.Item
              key={value}
              onClick={() => setTheme(value)}
              className='justify-between px-3'
            >
              <span className='flex items-center gap-2'>
                <Icon className='w-4 h-4' />
                {label}
              </span>
              {active && <CheckIcon className='w-4 h-4 text-teal-900 dark:text-teal-400' />}
            </DDM.Item>
          );
        })}
      </DDM.PortalContent>
    </DDM.Root>
  );
}
