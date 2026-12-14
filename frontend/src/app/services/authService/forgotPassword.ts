import { httpClient } from '../httpClient';

export type ForgotPasswordRequest = {
  email: string;
};

export type ForgotPasswordResponse = {
  message: string;
};

export const forgotPassword = async (params: ForgotPasswordRequest) => {
  const { data } = await httpClient.post<ForgotPasswordResponse>('/auth/forgot-password', params);
  return data;
};
