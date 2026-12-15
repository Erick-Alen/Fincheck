import axios from 'axios'
import { storageKeys } from '../config/storageKeys';

let unauthorizedHandler: (() => void) | undefined;

export function setUnauthorizedHandler(handler?: () => void) {
  unauthorizedHandler = handler;
}

export const httpClient = axios.create({
  baseURL: import.meta.env.VITE_API_URL,
  // headers: {
  //   'Content-Type': 'application/json',
  // },
})

//declaring interceptors
httpClient.interceptors.request.use(async config => {
  const accessToken = localStorage.getItem(storageKeys.ACCESS_TOKEN);
  if (accessToken) {
    config.headers['Authorization'] = `Bearer ${accessToken}`
  }
  return config;

})
httpClient.interceptors.response.use(
  async data => {
    // await sleep(1500)
    return data;
  },
  error => {
    if (
      axios.isAxiosError(error) &&
      error.response?.status === 401 &&
      localStorage.getItem(storageKeys.ACCESS_TOKEN)
    ) {
      unauthorizedHandler?.();
    }
    return Promise.reject(error);
  },
)
