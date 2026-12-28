import { useMutation } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'react-hot-toast';
import { useAuth } from '@/app/hooks/useAuth';
import { usersService } from '@/app/services/usersService';
import { Button } from './Button';
import { Input } from './Input';
import { Modal } from './Modal';
import { Spinner } from './Spinner';

type DeleteAccountModalProps = {
  open: boolean;
  onClose: () => void;
};

function extractApiError(error: unknown, fallback: string): string {
  if (isAxiosError(error)) {
    const data: unknown = error.response?.data;
    if (data !== null && typeof data === 'object' && 'message' in data) {
      if (typeof data.message === 'string') return data.message;
      if (Array.isArray(data.message) && typeof data.message[0] === 'string') {
        return data.message[0];
      }
    }
  }
  return fallback;
}

export function DeleteAccountModal({ open, onClose }: DeleteAccountModalProps) {
  const { signOut } = useAuth();
  const [codeSent, setCodeSent] = useState(false);
  const [code, setCode] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [scheduledOut, setScheduledOut] = useState(false);
  const signOutTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (signOutTimerRef.current !== null) {
        window.clearTimeout(signOutTimerRef.current);
      }
    };
  }, []);

  const exportMutation = useMutation({ mutationFn: usersService.exportData });
  const requestMutation = useMutation({ mutationFn: usersService.requestDeletion });
  const confirmMutation = useMutation({ mutationFn: usersService.confirmDeletion });

  const handleExport = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const payload = await exportMutation.mutateAsync();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'fincheck-export.json';
      link.click();
      URL.revokeObjectURL(url);
      setStatusMessage('Data export downloaded.');
    } catch (error) {
      setErrorMessage(extractApiError(error, 'Could not export account data.'));
    }
  };

  const handleRequestCode = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const response = await requestMutation.mutateAsync();
      setCodeSent(true);
      setStatusMessage(response.message);
    } catch (error) {
      setErrorMessage(extractApiError(error, 'Could not send deletion code.'));
    }
  };

  const handleConfirm = async (event: React.FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    try {
      const response = await confirmMutation.mutateAsync({
        code: code.trim(),
        confirmation: confirmation.trim(),
      });
      setScheduledOut(true);
      setStatusMessage(`${response.message} Signing out…`);
      toast.success('Account scheduled for deletion (30-day grace period).');
      signOutTimerRef.current = window.setTimeout(() => {
        onClose();
        signOut();
      }, 1500);
    } catch (error) {
      setErrorMessage(extractApiError(error, 'Could not delete account.'));
    }
  };

  return (
    <Modal open={open} onClose={onClose} title='Delete account'>
      <div className='space-y-4'>
        <p className='text-sm text-gray-700 dark:text-gray-300'>
          Deleting your account revokes all sessions immediately and schedules permanent removal in 30 days.
        </p>

        {statusMessage && (
          <div
            role='status'
            className='flex items-center gap-2 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/60 px-3 py-2 text-xs text-teal-900 dark:text-teal-200'
          >
            {scheduledOut && <Spinner className='w-4 h-4 shrink-0' />}
            <span>{statusMessage}</span>
          </div>
        )}

        {errorMessage && (
          <div
            role='alert'
            className='rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/60 px-3 py-2 text-xs text-red-900 dark:text-red-300'
          >
            {errorMessage}
          </div>
        )}

        <div className='flex flex-col gap-2'>
          <Button
            type='button'
            variant='ghost'
            isPending={exportMutation.isPending}
            onClick={() => void handleExport()}
          >
            Export my data
          </Button>
          <Button
            type='button'
            variant='ghost'
            isPending={requestMutation.isPending}
            onClick={() => void handleRequestCode()}
          >
            Send verification code
          </Button>
        </div>

        {codeSent && (
          <form onSubmit={handleConfirm} className='flex flex-col gap-3 pt-2 border-t border-gray-200 dark:border-gray-800'>
            <Input
              name='deletionCode'
              value={code}
              onChange={event => setCode(event.target.value)}
              placeholder='6-digit code'
              inputMode='numeric'
              maxLength={6}
              required
            />
            <Input
              name='deletionConfirmation'
              value={confirmation}
              onChange={event => setConfirmation(event.target.value)}
              placeholder='Type DELETE to confirm'
              required
            />
            <Button
              type='submit'
              variant='danger'
              isPending={confirmMutation.isPending}
            >
              Delete my account
            </Button>
          </form>
        )}
      </div>
    </Modal>
  );
}
