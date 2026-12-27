import { forgotPassword } from './forgotPassword';
import {
  completeOAuth,
  getProviders,
  requestEmailOtp,
  startOAuth,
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
  requestEmailOtp,
  verifyEmailOtp,
};
