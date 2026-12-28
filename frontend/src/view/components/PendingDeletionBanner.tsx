import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-hot-toast';
import { QUERY_KEYS } from '@/app/config/constants';
import { useAuth } from '@/app/hooks/useAuth';
import { usersService } from '@/app/services/usersService';
import { Button } from './Button';

export function PendingDeletionBanner() {
  const { user } = useAuth();
  const queryClient = useQueryClient();

  const exportMutation = useMutation({ mutationFn: usersService.exportData });
  const reactivateMutation = useMutation({
    mutationFn: usersService.reactivateSelf,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.USERS_ME });
      toast.success('Account reactivated! Full access restored.');
    },
  });

  if (!user?.deletedAt) {
    return null;
  }

  const purgeDate = user.scheduledPurgeAt
    ? new Date(user.scheduledPurgeAt).toLocaleDateString()
    : '30 days';

  const handleExport = async () => {
    try {
      const payload = await exportMutation.mutateAsync();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'fincheck-export.json';
      link.click();
      URL.revokeObjectURL(url);
      toast.success('Data export downloaded.');
    } catch {
      toast.error('Could not export account data.');
    }
  };

  return (
    <div
      role='status'
      className='rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3'
    >
      <div className='text-sm text-amber-950 dark:text-amber-200'>
        <strong className='font-semibold'>Read-only mode:</strong>{' '}
        Your account is scheduled for permanent deletion on {purgeDate}. You can review your records, export data, or reactivate anytime before then.
      </div>
      <div className='flex items-center gap-2 shrink-0'>
        <Button
          type='button'
          variant='ghost'
          className='h-9 px-3 text-xs'
          isPending={exportMutation.isPending}
          onClick={() => void handleExport()}
        >
          Export my data
        </Button>
        <Button
          type='button'
          className='h-9 px-3 text-xs'
          isPending={reactivateMutation.isPending}
          onClick={() => void reactivateMutation.mutateAsync()}
        >
          Reactivate account
        </Button>
      </div>
    </div>
  );
}
