import { httpClient } from '../httpClient';

export interface VerifyEmailRequest {
  email: string;
  code: string;
  password: string;
}

export interface VerifyEmailResponse {
  accessToken: string;
}

export async function verifyEmail(params: VerifyEmailRequest): Promise<VerifyEmailResponse> {
  const { data } = await httpClient.post<VerifyEmailResponse>('/auth/verify-email', params, {
    withCredentials: true,
  });
  return data;
}
