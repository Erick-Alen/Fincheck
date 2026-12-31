import { httpClient } from '../httpClient';

export type ResetPasswordRequest = {
  email: string;
  code: string;
  password: string;
};

export type ResetPasswordResponse = {
  message: string;
};

export const resetPassword = async (params: ResetPasswordRequest) => {
  const { data } = await httpClient.post<ResetPasswordResponse>('/auth/reset-password', params, {
    withCredentials: true,
  });
  return data;
};
