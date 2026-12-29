import { httpClient } from '../httpClient';

export type SignUpRequest = {
  name: string;
  email: string;
  password: string;
}
export type SignUpResponse = {
  verificationRequired: true;
}

export const signup = async (params: SignUpRequest) => {
  const { data } = await httpClient.post<SignUpResponse>('/auth/signup', params);
  return data;
};
