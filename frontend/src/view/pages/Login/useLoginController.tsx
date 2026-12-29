import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import toast from 'react-hot-toast';
import z from 'zod';
import { useAuth } from '@/app/hooks/useAuth';
import { authService } from '../../../app/services/authService';
import { SignInRequest } from '../../../app/services/authService/signin';

const schema = z.object({
  email: z.string().min(1, 'email mandatory').email('invalid email'),
  password: z.string().min(1, 'password mandatory').min(8, 'password must contain at least 8 characters'),
});

type FormData = z.infer<typeof schema>;

export interface PendingLoginVerification {
  email: string;
  password: string;
}

function isEmailNotVerifiedError(error: unknown): boolean {
  if (!isAxiosError(error) || error.response?.status !== 403) {
    return false;
  }
  const data: unknown = error.response?.data;
  return data !== null && typeof data === 'object' && 'code' in data && data.code === 'EMAIL_NOT_VERIFIED';
}

export const useLoginController = () => {
  const [pendingVerification, setPendingVerification] = useState<PendingLoginVerification | null>(null);

  const {
    handleSubmit,
    register,
    formState: { errors },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
  });

  const { mutateAsync, isPending } = useMutation({
    mutationFn: async (data: SignInRequest) => {
      return authService.signin(data);
    },
  });

  const { signIn } = useAuth();

  const onSubmit = handleSubmit(async data => {
    try {
      const { accessToken } = await mutateAsync(data);
      signIn(accessToken);
      toast.success('logged in!');
    } catch (error) {
      if (isEmailNotVerifiedError(error)) {
        const normalizedEmail = data.email.trim().toLowerCase();
        try {
          await authService.requestEmailOtp({ email: normalizedEmail });
        } catch {
          // User can still tap Resend code in EmailVerificationStep.
        }
        setPendingVerification({
          email: normalizedEmail,
          password: data.password,
        });
        return;
      }
      toast.error('Invalid credentials!');
    }
  });

  const clearPendingVerification = () => {
    setPendingVerification(null);
  };

  return {
    onSubmit,
    register,
    errors,
    isPending,
    pendingVerification,
    clearPendingVerification,
  };
};
