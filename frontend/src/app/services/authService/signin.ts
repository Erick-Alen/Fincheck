import { httpClient } from '../httpClient';

export type SignInRequest = {
  email: string;
  password: string;
}
type SignInResponse = {
  accessToken: string;
}

export const signin = async (params: SignInRequest) => {
  const { data } = await httpClient.post<SignInResponse>('/auth/signin', params, {
    withCredentials: true,
  });
  return data;
};
