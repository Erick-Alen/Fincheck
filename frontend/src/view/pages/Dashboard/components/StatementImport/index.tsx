import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Cross2Icon, UploadIcon } from '@radix-ui/react-icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { QUERY_KEYS } from '@/app/config/constants';
import { useAuth } from '@/app/hooks/useAuth';
import { useBankAccounts } from '@/app/hooks/useBankAccounts';
import { useCategories } from '@/app/hooks/useCategories';
import {
  statementImportsService,
  type StatementImportItem,
  type StatementImportStatus,
  type UpdateStatementImportItemPayload,
} from '@/app/services/statementImportsService';
import { Button } from '@/view/components/Button';
import { useDashboard } from '../DashboardContext/useDashboardContext';

interface StatementImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
}

const POLL_INTERVAL_MS = 2_000;
const DETAIL_PAGE_SIZE = 50;

const brlFormatter = new Intl.NumberFormat('pt-BR', {
  style: 'currency',
  currency: 'BRL',
});

function formatSignedCents(cents: number): string {
  const formatted = brlFormatter.format(Math.abs(cents) / 100);
  return cents < 0 ? `-${formatted}` : `+${formatted}`;
}

function formatStatusLabel(status: StatementImportStatus): string {
  switch (status) {
    case 'PENDING':
      return 'Pending';
    case 'PROCESSING':
      return 'Processing';
    case 'READY_FOR_REVIEW':
      return 'Ready for review';
    case 'COMMITTED':
      return 'Committed';
    case 'FAILED':
      return 'Failed';
  }
}

function formatFailureReason(code: string | null): string {
  switch (code) {
    case 'INVALID_STATEMENT':
      return 'Invalid statement format or values (INVALID_STATEMENT).';
    case 'ROW_LIMIT':
      return 'Statement exceeds the 1,000-row limit (ROW_LIMIT).';
    case 'UNSAFE_TEXT':
      return 'Statement contains disallowed control characters or spreadsheet formulas (UNSAFE_TEXT).';
    case 'EXPIRED':
      return 'Pending statement expired before processing completed (EXPIRED).';
    case 'ACCOUNT_INACTIVE':
      return 'Account is scheduled for deletion (ACCOUNT_INACTIVE).';
    case 'PROCESSING_FAILED':
      return 'Processing failed after retries (PROCESSING_FAILED).';
    default:
      return code ? `Processing failed (${code}).` : 'Processing failed.';
  }
}

function extractApiError(err: unknown): { status?: number; code?: string; message: string } {
  if (isAxiosError(err)) {
    const data = err.response?.data as { code?: string; message?: string | string[] } | undefined;
    const rawMsg = Array.isArray(data?.message) ? data.message.join(', ') : data?.message;
    return {
      status: err.response?.status,
      code: data?.code,
      message: rawMsg || err.message || 'Request failed.',
    };
  }
  return {
    message: err instanceof Error ? err.message : 'Request failed.',
  };
}

export function StatementImportDialog({
  open,
  onOpenChange,
  returnFocusRef,
}: StatementImportDialogProps) {
  const queryClient = useQueryClient();
  const { user, signedIn } = useAuth();
  const { accounts, isFetching: accountsLoading } = useBankAccounts();
  const { categories } = useCategories();
  const { openNewAccountModal } = useDashboard();

  const isReadOnlyGrace = Boolean(user?.deletedAt);

  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [detailPage, setDetailPage] = useState(1);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);

  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({});
  const [savingCount, setSavingCount] = useState(0);
  const [isCommitting, setIsCommitting] = useState(false);
  const commitInFlightRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!selectedAccountId && accounts.length > 0) {
      setSelectedAccountId(accounts[0].id);
    }
  }, [accounts, selectedAccountId]);

  useEffect(() => {
    if (!signedIn) {
      setSelectedBatchId(null);
      setSelectedFile(null);
      setNameDrafts({});
      setActionError(null);
      setStaleNotice(null);
    }
  }, [signedIn]);

  const accountsById = useMemo(
    () => new Map(accounts.map(acc => [acc.id, acc.name])),
    [accounts],
  );

  const historyQuery = useQuery({
    queryKey: [...QUERY_KEYS.STATEMENT_IMPORTS, 'list'],
    queryFn: () => statementImportsService.list({ page: 1, pageSize: 20 }),
    enabled: open && signedIn && selectedBatchId === null,
  });

  const detailQuery = useQuery({
    queryKey: [...QUERY_KEYS.STATEMENT_IMPORTS, 'detail', selectedBatchId, detailPage],
    queryFn: () =>
      statementImportsService.getDetail(selectedBatchId as string, {
        page: detailPage,
        pageSize: DETAIL_PAGE_SIZE,
      }),
    enabled: open && signedIn && selectedBatchId !== null,
    refetchInterval: query => {
      if (!open || !signedIn || !selectedBatchId) {
        return false;
      }
      const status = query.state.data?.status;
      if (status === 'PENDING' || status === 'PROCESSING') {
        return POLL_INTERVAL_MS;
      }
      return false;
    },
  });

  const detail = detailQuery.data;

  useEffect(() => {
    if (detail?.items) {
      setNameDrafts(prev => {
        const next: Record<string, string> = {};
        for (const item of detail.items) {
          next[item.id] = prev[item.id] !== undefined ? prev[item.id] : item.name;
        }
        return next;
      });
    }
  }, [detail?.id, detail?.revision, detail?.page, detail?.items]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setSelectedBatchId(null);
      setDetailPage(1);
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      setNameDrafts({});
      setUploadError(null);
      setActionError(null);
      setStaleNotice(null);
    }
    onOpenChange(nextOpen);
  };

  const handleUploadSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (isReadOnlyGrace || isUploading) {
      return;
    }
    if (!selectedAccountId) {
      setUploadError('Select a bank account first.');
      return;
    }
    if (!selectedFile) {
      setUploadError('Select a .csv or .ofx statement file.');
      return;
    }

    setUploadError(null);
    setActionError(null);
    setStaleNotice(null);
    setIsUploading(true);
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const accepted = await statementImportsService.upload({
        file: selectedFile,
        bankAccountId: selectedAccountId,
        timeZone,
      });
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      setDetailPage(1);
      setSelectedBatchId(accepted.id);
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.STATEMENT_IMPORTS });
    } catch (err) {
      const parsed = extractApiError(err);
      setUploadError(parsed.message);
    } finally {
      setIsUploading(false);
    }
  };

  const handlePatchItem = async (
    item: StatementImportItem,
    changes: Omit<UpdateStatementImportItemPayload, 'revision'>,
  ) => {
    if (!detail || isReadOnlyGrace || detail.status !== 'READY_FOR_REVIEW' || item.duplicate) {
      return;
    }
    const detailQueryKey = [...QUERY_KEYS.STATEMENT_IMPORTS, 'detail', detail.id, detailPage];
    const previousDetail = queryClient.getQueryData<typeof detail>(detailQueryKey);
    setActionError(null);
    setStaleNotice(null);
    setSavingCount(c => c + 1);
    queryClient.setQueryData(detailQueryKey, (current: typeof detail | undefined) => {
      if (!current) {
        return current;
      }
      return {
        ...current,
        items: current.items.map(existing =>
          existing.id === item.id
            ? {
                ...existing,
                ...(changes.name !== undefined ? { name: changes.name } : {}),
                ...(changes.type !== undefined ? { type: changes.type } : {}),
                ...(changes.categoryId !== undefined ? { categoryId: changes.categoryId } : {}),
                ...(changes.skip !== undefined ? { skip: changes.skip } : {}),
              }
            : existing,
        ),
      };
    });
    try {
      const updated = await statementImportsService.updateItem(detail.id, item.id, {
        revision: detail.revision,
        ...changes,
      });
      queryClient.setQueryData(detailQueryKey, (current: typeof detail | undefined) => {
        if (!current) {
          return current;
        }
        return {
          ...current,
          ...updated.summary,
          items: current.items.map(existing =>
            existing.id === updated.item.id ? updated.item : existing,
          ),
        };
      });
      setNameDrafts(prev => ({ ...prev, [updated.item.id]: updated.item.name }));
    } catch (err) {
      const parsed = extractApiError(err);
      if (parsed.status === 409 && parsed.code === 'STALE_REVIEW') {
        setStaleNotice(
          'This batch was updated in another session. Reloaded the latest version — review before confirming.',
        );
        setNameDrafts({});
        await detailQuery.refetch();
      } else {
        if (previousDetail) {
          queryClient.setQueryData(detailQueryKey, previousDetail);
        }
        setActionError(parsed.message);
      }
    } finally {
      setSavingCount(c => Math.max(0, c - 1));
    }
  };

  const handleCommit = async () => {
    if (
      !detail ||
      isReadOnlyGrace ||
      detail.status !== 'READY_FOR_REVIEW' ||
      savingCount > 0 ||
      detail.unresolvedCount > 0 ||
      commitInFlightRef.current
    ) {
      return;
    }
    commitInFlightRef.current = true;
    setIsCommitting(true);
    setActionError(null);
    setStaleNotice(null);
    try {
      const summary = await statementImportsService.commit(detail.id, {
        confirm: true,
        revision: detail.revision,
      });
      queryClient.setQueryData(
        [...QUERY_KEYS.STATEMENT_IMPORTS, 'detail', detail.id, detailPage],
        (current: typeof detail | undefined) => (current ? { ...current, ...summary } : current),
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.BANK_ACCOUNTS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.TRANSACTIONS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.ANALYTICS }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.STATEMENT_IMPORTS }),
      ]);
    } catch (err) {
      const parsed = extractApiError(err);
      if (parsed.status === 409 && parsed.code === 'STALE_REVIEW') {
        setStaleNotice(
          'This batch changed before confirmation. Reloaded the latest version — click Confirm & Import again to confirm.',
        );
        setNameDrafts({});
        await detailQuery.refetch();
      } else {
        setActionError(parsed.message);
      }
    } finally {
      commitInFlightRef.current = false;
      setIsCommitting(false);
    }
  };

  const totalDetailPages = detail ? Math.max(1, Math.ceil(detail.total / DETAIL_PAGE_SIZE)) : 1;
  const eligibleCount = detail
    ? Math.max(0, detail.totalRows - detail.duplicateCount - detail.skippedCount)
    : 0;

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className='fixed inset-0 z-50 bg-black/50 backdrop-blur-xs' />
        <Dialog.Content
          onCloseAutoFocus={event => {
            if (returnFocusRef?.current) {
              event.preventDefault();
              returnFocusRef.current.focus();
            }
          }}
          className='fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[min(96vw,56rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl bg-white dark:bg-gray-900 shadow-2xl border border-gray-200 dark:border-gray-800 focus:outline-none'
        >
          <header className='flex items-center justify-between border-b border-gray-200 dark:border-gray-800 px-5 py-4'>
            <div>
              <Dialog.Title className='text-lg font-bold tracking-tight text-gray-900 dark:text-gray-100'>
                Import statement
              </Dialog.Title>
              <Dialog.Description className='text-xs text-gray-600 dark:text-gray-400'>
                Upload a BRL OFX or CSV bank statement, review suggested categories, and confirm once.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type='button'
                aria-label='Close import dialog'
                className='flex h-9 w-9 items-center justify-center rounded-full text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800'
              >
                <Cross2Icon className='h-5 w-5' />
              </button>
            </Dialog.Close>
          </header>

          <div className='flex-1 overflow-y-auto px-5 py-4 space-y-5'>
            {selectedBatchId === null ? (
              <>
                {isReadOnlyGrace ? (
                  <div
                    role='status'
                    className='rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 p-3 text-sm text-amber-950 dark:text-amber-200'
                  >
                    Read-only mode: new statement uploads and edits are disabled while your account is scheduled for deletion. You can still inspect previous imports below.
                  </div>
                ) : (
                  <section aria-label='Upload bank statement' className='space-y-3 rounded-xl border border-gray-200 dark:border-gray-800 p-4'>
                    {accountsLoading ? (
                      <p className='text-sm text-gray-600 dark:text-gray-400'>Loading bank accounts...</p>
                    ) : accounts.length === 0 ? (
                      <div className='space-y-2'>
                        <p className='text-sm text-gray-700 dark:text-gray-300'>
                          Create a bank account before importing a statement.
                        </p>
                        <Button
                          type='button'
                          className='h-9 px-3 text-xs'
                          onClick={() => {
                            handleOpenChange(false);
                            openNewAccountModal();
                          }}
                        >
                          Create bank account
                        </Button>
                      </div>
                    ) : (
                      <form onSubmit={e => void handleUploadSubmit(e)} className='space-y-3'>
                        <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
                          <label className='flex flex-col gap-1 text-xs font-medium text-gray-700 dark:text-gray-300'>
                            Bank account
                            <select
                              aria-label='Bank account'
                              value={selectedAccountId}
                              onChange={e => setSelectedAccountId(e.target.value)}
                              className='h-10 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-3 text-sm text-gray-900 dark:text-gray-100'
                            >
                              {accounts.map(acc => (
                                <option key={acc.id} value={acc.id}>
                                  {acc.name}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className='flex flex-col gap-1 text-xs font-medium text-gray-700 dark:text-gray-300'>
                            Statement file (.csv or .ofx)
                            <input
                              ref={fileInputRef}
                              type='file'
                              aria-label='Statement file'
                              accept='.csv,.ofx,text/csv,application/vnd.ms-excel,application/x-ofx,application/ofx,text/plain'
                              onChange={e => {
                                setSelectedFile(e.target.files?.[0] ?? null);
                                setUploadError(null);
                              }}
                              className='h-10 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-2 py-1.5 text-xs text-gray-900 dark:text-gray-100'
                            />
                          </label>
                        </div>

                        <p className='text-xs text-gray-600 dark:text-gray-400'>
                          Accepted formats: UTF-8 BRL <strong>.csv</strong> (<code>date,description,amount</code> or <code>date;description;amount</code>) and single-account <strong>.ofx</strong>. Max 5 MiB, 1–1,000 rows.
                        </p>
                        <p className='text-[11px] text-gray-500 dark:text-gray-400'>
                          Deduplication note: identical fallback rows across partially overlapping exports may align differently, and FITID-bearing vs. fallback exports cannot be reconciled automatically.
                        </p>

                        {uploadError && (
                          <div
                            role='alert'
                            className='flex items-center justify-between gap-2 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/60 px-3 py-2 text-xs text-red-800 dark:text-red-200'
                          >
                            <span>{uploadError}</span>
                            <button
                              type='button'
                              onClick={() => void handleUploadSubmit()}
                              className='font-semibold underline shrink-0'
                            >
                              Retry
                            </button>
                          </div>
                        )}

                        <div className='flex justify-end'>
                          <Button
                            type='submit'
                            isPending={isUploading}
                            disabled={isUploading || !selectedFile || !selectedAccountId}
                            className='h-10 px-4 text-sm gap-2'
                          >
                            <UploadIcon className='h-4 w-4' />
                            Upload statement
                          </Button>
                        </div>
                      </form>
                    )}
                  </section>
                )}

                <section aria-label='Recent imports' className='space-y-2'>
                  <h3 className='text-sm font-semibold text-gray-900 dark:text-gray-100'>
                    Recent imports
                  </h3>
                  {historyQuery.isLoading ? (
                    <p className='text-xs text-gray-600 dark:text-gray-400'>Loading recent imports...</p>
                  ) : historyQuery.isError ? (
                    <div
                      role='alert'
                      className='flex items-center justify-between rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/60 px-3 py-2 text-xs text-red-800 dark:text-red-200'
                    >
                      <span>Could not load import history.</span>
                      <button
                        type='button'
                        onClick={() => void historyQuery.refetch()}
                        className='font-semibold underline'
                      >
                        Retry
                      </button>
                    </div>
                  ) : (historyQuery.data?.items.length ?? 0) === 0 ? (
                    <p className='text-xs text-gray-500 dark:text-gray-400'>
                      No statement imports yet.
                    </p>
                  ) : (
                    <ul className='divide-y divide-gray-200 dark:divide-gray-800 rounded-xl border border-gray-200 dark:border-gray-800'>
                      {historyQuery.data!.items.map(batch => (
                        <li
                          key={batch.id}
                          className='flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs'
                        >
                          <div className='space-y-0.5'>
                            <div className='font-semibold text-gray-900 dark:text-gray-100'>
                              {accountsById.get(batch.bankAccountId) ?? batch.bankAccountId}
                            </div>
                            <div className='text-gray-500 dark:text-gray-400'>
                              {new Date(batch.createdAt).toLocaleString()} · {formatStatusLabel(batch.status)}
                              {batch.totalRows > 0 ? ` · ${batch.totalRows} rows` : ''}
                            </div>
                          </div>
                          <button
                            type='button'
                            onClick={() => {
                              setDetailPage(1);
                              setActionError(null);
                              setStaleNotice(null);
                              setSelectedBatchId(batch.id);
                            }}
                            className='rounded-lg border border-teal-700 px-3 py-1.5 text-xs font-semibold text-teal-800 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/40'
                          >
                            {batch.status === 'READY_FOR_REVIEW' ? 'Resume review' : 'Open'}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </>
            ) : (
              <div className='space-y-4'>
                <div className='flex items-center justify-between gap-2'>
                  <button
                    type='button'
                    onClick={() => {
                      setSelectedBatchId(null);
                      setActionError(null);
                      setStaleNotice(null);
                    }}
                    className='text-xs font-semibold text-teal-800 dark:text-teal-400 hover:underline'
                  >
                    ← Back to imports
                  </button>
                  {detail && (
                    <span className='text-xs text-gray-500 dark:text-gray-400'>
                      Account: <strong>{accountsById.get(detail.bankAccountId) ?? detail.bankAccountId}</strong>
                    </span>
                  )}
                </div>

                {detailQuery.isLoading ? (
                  <p role='status' className='text-sm text-gray-600 dark:text-gray-400'>
                    Loading statement batch...
                  </p>
                ) : detailQuery.isError || !detail ? (
                  <div
                    role='alert'
                    className='flex items-center justify-between rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/60 px-3 py-2 text-xs text-red-800 dark:text-red-200'
                  >
                    <span>Could not load statement batch.</span>
                    <button
                      type='button'
                      onClick={() => void detailQuery.refetch()}
                      className='font-semibold underline'
                    >
                      Retry
                    </button>
                  </div>
                ) : (
                  <>
                    <h3
                      role='status'
                      className='text-base font-bold text-gray-900 dark:text-gray-100'
                    >
                      Status: {formatStatusLabel(detail.status)}
                    </h3>

                    {(detail.status === 'PENDING' || detail.status === 'PROCESSING') && (
                      <div className='rounded-xl border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/40 p-4 text-sm text-teal-900 dark:text-teal-200'>
                        Processing statement rows and checking for duplicates...
                      </div>
                    )}

                    {detail.status === 'FAILED' && (
                      <div
                        role='alert'
                        className='space-y-3 rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/50 p-4 text-sm text-red-900 dark:text-red-200'
                      >
                        <p>{formatFailureReason(detail.errorMessage)}</p>
                        {!isReadOnlyGrace && (
                          <Button
                            type='button'
                            className='h-9 px-3 text-xs'
                            onClick={() => {
                              setSelectedBatchId(null);
                              setUploadError(null);
                            }}
                          >
                            Upload another file
                          </Button>
                        )}
                      </div>
                    )}

                    {staleNotice && (
                      <div
                        role='alert'
                        className='rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 px-3 py-2 text-xs text-amber-950 dark:text-amber-200'
                      >
                        {staleNotice}
                      </div>
                    )}

                    {actionError && (
                      <div
                        role='alert'
                        className='flex items-center justify-between gap-2 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/60 px-3 py-2 text-xs text-red-800 dark:text-red-200'
                      >
                        <span>{actionError}</span>
                        <button
                          type='button'
                          onClick={() => void detailQuery.refetch()}
                          className='font-semibold underline shrink-0'
                        >
                          Retry
                        </button>
                      </div>
                    )}

                    {(detail.status === 'READY_FOR_REVIEW' || detail.status === 'COMMITTED') && (
                      <div className='space-y-3'>
                        <div className='overflow-x-auto rounded-xl border border-gray-200 dark:border-gray-800'>
                          <table className='w-full text-left text-xs'>
                            <thead className='hidden sm:table-header-group bg-gray-50 dark:bg-gray-950 text-gray-600 dark:text-gray-400 border-b border-gray-200 dark:border-gray-800'>
                              <tr>
                                <th className='px-3 py-2'>Day</th>
                                <th className='px-3 py-2'>Description</th>
                                <th className='px-3 py-2'>Amount</th>
                                <th className='px-3 py-2'>Type</th>
                                <th className='px-3 py-2'>Category</th>
                                <th className='px-3 py-2'>State</th>
                              </tr>
                            </thead>
                            <tbody className='divide-y divide-gray-200 dark:divide-gray-800'>
                              {detail.items.map(item => {
                                const rowDisabled =
                                  isReadOnlyGrace ||
                                  detail.status !== 'READY_FOR_REVIEW' ||
                                  item.duplicate;
                                const matchingCategories = categories.filter(
                                  c => c.type === item.type,
                                );
                                const draftName = nameDrafts[item.id] ?? item.name;

                                return (
                                  <tr
                                    key={item.id}
                                    data-testid={`import-row-${item.rowNumber}`}
                                    className={`flex flex-col gap-2 p-3 sm:table-row sm:p-0 ${
                                      item.duplicate
                                        ? 'bg-gray-100/80 dark:bg-gray-800/40 text-gray-500'
                                        : item.skip
                                        ? 'bg-amber-50/50 dark:bg-amber-950/20'
                                        : ''
                                    }`}
                                  >
                                    <td className='sm:px-3 sm:py-2 whitespace-nowrap font-mono text-gray-700 dark:text-gray-300'>
                                      <span className='font-sans font-semibold text-gray-500 sm:hidden mr-2'>
                                        Day:
                                      </span>
                                      {item.day}
                                    </td>
                                    <td className='sm:px-3 sm:py-2'>
                                      <span className='font-semibold text-gray-500 sm:hidden block mb-1'>
                                        Description
                                      </span>
                                      <input
                                        type='text'
                                        aria-label={`Row ${item.rowNumber} description`}
                                        disabled={rowDisabled}
                                        value={draftName}
                                        onChange={e =>
                                          setNameDrafts(prev => ({
                                            ...prev,
                                            [item.id]: e.target.value,
                                          }))
                                        }
                                        onBlur={() => {
                                          if (draftName.trim() !== item.name && !rowDisabled) {
                                            void handlePatchItem(item, { name: draftName });
                                          }
                                        }}
                                        className='w-full min-w-[10rem] rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-2 py-1 text-xs text-gray-900 dark:text-gray-100 disabled:opacity-60'
                                      />
                                    </td>
                                    <td
                                      className={`sm:px-3 sm:py-2 whitespace-nowrap font-semibold ${
                                        item.signedAmountCents < 0
                                          ? 'text-red-600 dark:text-red-400'
                                          : 'text-emerald-600 dark:text-emerald-400'
                                      }`}
                                    >
                                      <span className='font-normal text-gray-500 sm:hidden mr-2'>
                                        Amount:
                                      </span>
                                      {formatSignedCents(item.signedAmountCents)}
                                    </td>
                                    <td className='sm:px-3 sm:py-2'>
                                      <span className='font-semibold text-gray-500 sm:hidden block mb-1'>
                                        Type
                                      </span>
                                      <select
                                        aria-label={`Row ${item.rowNumber} type`}
                                        disabled={rowDisabled}
                                        value={item.type}
                                        onChange={e =>
                                          void handlePatchItem(item, {
                                            type: e.target.value as 'INCOME' | 'OUTCOME',
                                          })
                                        }
                                        className='rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-2 py-1 text-xs text-gray-900 dark:text-gray-100 disabled:opacity-60'
                                      >
                                        <option value='OUTCOME'>Expense</option>
                                        <option value='INCOME'>Income</option>
                                      </select>
                                    </td>
                                    <td className='sm:px-3 sm:py-2'>
                                      <span className='font-semibold text-gray-500 sm:hidden block mb-1'>
                                        Category
                                      </span>
                                      <select
                                        aria-label={`Row ${item.rowNumber} category`}
                                        disabled={rowDisabled}
                                        value={item.categoryId ?? ''}
                                        onChange={e =>
                                          void handlePatchItem(item, {
                                            categoryId: e.target.value || null,
                                          })
                                        }
                                        className='w-full min-w-[8rem] rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-2 py-1 text-xs text-gray-900 dark:text-gray-100 disabled:opacity-60'
                                      >
                                        <option value=''>Unassigned</option>
                                        {matchingCategories.map(cat => (
                                          <option key={cat.id} value={cat.id}>
                                            {cat.name}
                                          </option>
                                        ))}
                                      </select>
                                    </td>
                                    <td className='sm:px-3 sm:py-2 whitespace-nowrap'>
                                      {item.duplicate ? (
                                        <span className='inline-flex rounded-full bg-gray-200 dark:bg-gray-700 px-2 py-0.5 text-[11px] font-semibold text-gray-700 dark:text-gray-200'>
                                          Duplicate
                                        </span>
                                      ) : (
                                        <label className='inline-flex items-center gap-1.5 cursor-pointer'>
                                          <input
                                            type='checkbox'
                                            aria-label={`Row ${item.rowNumber} skip`}
                                            disabled={rowDisabled}
                                            checked={item.skip}
                                            onChange={e =>
                                              void handlePatchItem(item, {
                                                skip: e.target.checked,
                                              })
                                            }
                                          />
                                          <span className='text-[11px] font-medium'>
                                            {item.skip ? 'Skipped' : 'New'}
                                          </span>
                                        </label>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>

                        {totalDetailPages > 1 && (
                          <div className='flex items-center justify-between text-xs text-gray-600 dark:text-gray-400'>
                            <span>
                              Page {detailPage} of {totalDetailPages}
                            </span>
                            <div className='flex gap-2'>
                              <button
                                type='button'
                                disabled={detailPage <= 1}
                                onClick={() => setDetailPage(p => Math.max(1, p - 1))}
                                className='rounded border border-gray-300 dark:border-gray-700 px-2.5 py-1 disabled:opacity-40'
                              >
                                Previous
                              </button>
                              <button
                                type='button'
                                disabled={detailPage >= totalDetailPages}
                                onClick={() =>
                                  setDetailPage(p => Math.min(totalDetailPages, p + 1))
                                }
                                className='rounded border border-gray-300 dark:border-gray-700 px-2.5 py-1 disabled:opacity-40'
                              >
                                Next
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {detail && (detail.status === 'READY_FOR_REVIEW' || detail.status === 'COMMITTED') && (
            <footer className='sticky bottom-0 flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-950 px-5 py-3 text-xs'>
              <div className='space-y-0.5 text-gray-700 dark:text-gray-300'>
                {detail.status === 'COMMITTED' ? (
                  <p className='font-semibold text-teal-800 dark:text-teal-300'>
                    Import complete: {detail.importedCount} imported · {detail.duplicateCount} duplicates · {detail.skippedCount} skipped
                  </p>
                ) : (
                  <>
                    <p>
                      <strong>{accountsById.get(detail.bankAccountId) ?? detail.bankAccountId}</strong> · Eligible: <strong>{eligibleCount}</strong> · Duplicates: <strong>{detail.duplicateCount}</strong> · Skipped: <strong>{detail.skippedCount}</strong>
                    </p>
                    {detail.unresolvedCount > 0 && (
                      <p className='text-amber-700 dark:text-amber-400 font-medium'>
                        {detail.unresolvedCount} eligible row(s) still need a category across all pages.
                      </p>
                    )}
                  </>
                )}
              </div>

              {detail.status === 'READY_FOR_REVIEW' && !isReadOnlyGrace && (
                <Button
                  type='button'
                  isPending={isCommitting}
                  disabled={
                    isCommitting || savingCount > 0 || detail.unresolvedCount > 0
                  }
                  onClick={() => void handleCommit()}
                  className='h-10 px-4 text-xs'
                >
                  Confirm &amp; Import
                </Button>
              )}
            </footer>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
