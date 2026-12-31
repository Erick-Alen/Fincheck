import { httpClient } from '../httpClient';

export async function refresh() {
  const { data } = await httpClient.post<{ accessToken: string }>('/auth/refresh', undefined, {
    withCredentials: true,
    headers: { 'X-Fincheck-CSRF': '1' },
  });
  return data;
}

export async function signout() {
  await httpClient.post('/auth/signout', undefined, {
    withCredentials: true,
    headers: { 'X-Fincheck-CSRF': '1' },
  });
}
