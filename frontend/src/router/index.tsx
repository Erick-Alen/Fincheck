import { Suspense, lazy } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { LaunchScreen } from '@/view/components/LaunchScreen';
import { AuthGuard } from './AuthGuard';
import { routes } from './routes';

const Login = lazy(() => import('../view/pages/Login'));
const Register = lazy(() => import('../view/pages/Register'));
const ForgotPassword = lazy(() => import('../view/pages/ForgotPassword'));
const ResetPassword = lazy(() => import('../view/pages/ResetPassword'));
const OAuthCallback = lazy(() => import('../view/pages/OAuthCallback'));
const Dashboard = lazy(() => import('../view/pages/Dashboard'));
const AuthLayout = lazy(() => import('../view/Layouts/AuthLayout'));

export const Router = () => {
  return (
    <Suspense fallback={<LaunchScreen isLoading />}>
      <BrowserRouter>
        <Routes>
          <Route element={<AuthGuard isPrivate={false} />}>
            <Route element={<AuthLayout />}>
              <Route path={routes.login} element={<Login />} />
              <Route path={routes.register} element={<Register />} />
              <Route path={routes.forgotPassword} element={<ForgotPassword />} />
              <Route path={routes.resetPassword} element={<ResetPassword />} />
            </Route>
          </Route>

          <Route element={<AuthLayout />}>
            <Route path={routes.oauthCallback} element={<OAuthCallback />} />
            <Route path={routes.oauthLinkCallback} element={<OAuthCallback />} />
          </Route>

          <Route element={<AuthGuard isPrivate />}>
            <Route path={routes.dashboard} element={<Dashboard />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </Suspense>
  );
};
