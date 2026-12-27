import { forgotPassword } from './forgotPassword';
import {
  completeOAuth,
  completeOAuthLink,
  getProviders,
  requestEmailOtp,
  startOAuth,
  startOAuthLink,
  verifyEmailOtp,
} from './providers';
import { resetPassword } from './resetPassword';
import { signin } from './signin';
import { signup } from './signup';

export const authService = {
  signup,
  signin,
  forgotPassword,
  resetPassword,
  getProviders,
  startOAuth,
  completeOAuth,
  startOAuthLink,
  completeOAuthLink,
  requestEmailOtp,
  verifyEmailOtp,
};
