import { cn } from '@/app/utils/cn';
import * as RdxDialog from '@radix-ui/react-dialog';
import { Cross2Icon } from '@radix-ui/react-icons';

type ModalProps = {
  open: boolean;
  title: string;
  children: React.ReactNode;
  rightAction?: React.ReactNode;
  onClose?: () => void;
};

export const Modal = ({ children, title, open, rightAction, onClose }: ModalProps) => {
  return (
    <RdxDialog.Root open={open} onOpenChange={onClose}>
      <RdxDialog.Portal>
        <RdxDialog.Overlay
          className={cn(
            'inset-0 fixed bg-black/75 backdrop-blur-[2px] z-50',
            'data-[state=open]:animate-overlayShow'
          )}
        />
        <RdxDialog.Content
          aria-describedby={undefined}
          className={cn(
            'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 bg-white dark:bg-gray-900 dark:border dark:border-gray-800 rounded-2xl z-50 p-6 space-y-10 w-full max-w-[400px]',
            'data-[state=open]:animate-contentShow',
            'shadow-[0px_11px_20px_0px_rgba(0,0,0,0.10)]'
          )}
        >
          <header className='h-12 flex justify-between items-center text-gray-800 dark:text-gray-100'>
            <button
              type='button'
              aria-label='Close dialog'
              onClick={onClose}
              className='w-12 h-12 p-3 flex items-center justify-center outline-none'
            >
              <Cross2Icon className='w-6 h-6' />
            </button>
            <RdxDialog.Title className='text-lg font-bold tracking-[-0.5px]'>{title}</RdxDialog.Title>
            <div className='w-12 h-12 p-3 flex items-center justify-center'>
              {rightAction}
            </div>
          </header>
          <div>{children}</div>
        </RdxDialog.Content>
      </RdxDialog.Portal>
    </RdxDialog.Root>
  );
};
