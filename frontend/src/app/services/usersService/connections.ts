import type { OAuthProviderSlug } from '../authService/providers';
import { httpClient } from '../httpClient';

export interface LinkedProvider {
  provider: OAuthProviderSlug;
  createdAt: string;
}

export interface UserConnectionsResponse {
  hasPassword: boolean;
  enabledProviders: OAuthProviderSlug[];
  linkedProviders: LinkedProvider[];
}

export async function getConnections() {
  const { data } = await httpClient.get<UserConnectionsResponse>('/users/me/connections');
  return data;
}

export async function unlinkConnection(provider: OAuthProviderSlug) {
  const { data } = await httpClient.delete<{ unlinked: boolean; provider: OAuthProviderSlug }>(
    `/users/me/connections/${provider}`,
  );
  return data;
}

export async function setPassword(body: { password: string; currentPassword?: string }) {
  const { data } = await httpClient.post<{ message: string; accessToken: string }>(
    '/users/me/password',
    body,
    { withCredentials: true },
  );
  return data;
}
