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
import { refresh, signout } from './session';
import { signin } from './signin';
import { signup } from './signup';
import { verifyEmail } from './verifyEmail';

export const authService = {
  signup,
  signin,
  verifyEmail,
  forgotPassword,
  resetPassword,
  refresh,
  signout,
  getProviders,
  startOAuth,
  completeOAuth,
  startOAuthLink,
  completeOAuthLink,
  requestEmailOtp,
  verifyEmailOtp,
};
