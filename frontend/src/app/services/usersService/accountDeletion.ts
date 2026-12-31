import { httpClient } from '../httpClient';

export async function exportData() {
  const { data } = await httpClient.get<Record<string, unknown>>('/users/me/export');
  return data;
}

export async function requestDeletion() {
  const { data } = await httpClient.post<{ message: string }>('/users/me/delete/request');
  return data;
}

export async function confirmDeletion(body: { code: string; confirmation: string }) {
  const { data } = await httpClient.post<{ message: string; scheduledPurgeAt: string }>(
    '/users/me/delete/confirm',
    body,
    { withCredentials: true },
  );
  return data;
}

export async function reactivateSelf() {
  const { data } = await httpClient.post<{ message: string }>('/users/me/reactivate');
  return data;
}
