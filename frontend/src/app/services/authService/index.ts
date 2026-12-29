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
import { verifyEmail } from './verifyEmail';

export const authService = {
  signup,
  signin,
  verifyEmail,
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
