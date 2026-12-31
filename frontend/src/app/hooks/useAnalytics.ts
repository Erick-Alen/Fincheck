import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { QUERY_KEYS } from '../config/constants';
import { analyticsService, AnalyticsSummaryParams } from '../services/analyticsService';

export function useAnalyticsSummary(params: AnalyticsSummaryParams, enabled = true) {
  return useQuery({
    queryKey: [...QUERY_KEYS.ANALYTICS, params],
    queryFn: () => analyticsService.getSummary(params),
    enabled,
  });
}

export function useUpsertBudget() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ categoryId, monthlyLimit }: { categoryId: string; monthlyLimit: number }) =>
      analyticsService.upsertBudget(categoryId, monthlyLimit),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.ANALYTICS });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.BUDGETS });
    },
  });
}

export function useDeleteBudget() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (categoryId: string) => analyticsService.deleteBudget(categoryId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.ANALYTICS });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.BUDGETS });
    },
  });
}
