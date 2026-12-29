import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import toast from 'react-hot-toast';
import { z } from 'zod';
import { authService } from '../../../app/services/authService';
import { SignUpRequest } from '../../../app/services/authService/signup';

const schema = z.object({
  name: z.string().min(1, 'name mandatory'),
  email: z.string().min(1, 'email mandatory').email('invalid email'),
  password: z
    .string()
    .min(1, 'password mandatory')
    .min(8, 'password must contain at least 8 characters'),
});

type FormData = z.infer<typeof schema>;

export interface PendingVerification {
  email: string;
  password: string;
}

export const useRegisterController = () => {
  const [pendingVerification, setPendingVerification] = useState<PendingVerification | null>(null);

  const {
    handleSubmit,
    register,
    formState: { errors },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
  });

  const { mutateAsync, isPending } = useMutation({
    mutationFn: async (data: SignUpRequest) => {
      return authService.signup(data);
    },
  });

  const onSubmit = handleSubmit(async data => {
    try {
      const result = await mutateAsync(data);
      if (result.verificationRequired) {
        setPendingVerification({
          email: data.email.trim().toLowerCase(),
          password: data.password,
        });
      }
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === 409) {
        toast.error('Email already in use.');
        return;
      }
      toast.error('Could not create account. Try again.');
    }
  });

  const clearPendingVerification = () => {
    setPendingVerification(null);
  };

  return {
    register,
    errors,
    onSubmit,
    isPending,
    pendingVerification,
    clearPendingVerification,
  };
};
