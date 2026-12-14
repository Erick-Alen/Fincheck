import { z } from 'zod';
import type { BankAccount } from '@/app/entities/BankAccount';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { bankAccountsService } from '@/app/services/bankAccountsService';
import { currencyStringToNumber } from '@/app/utils/currencyStringToNumber';
import toast from 'react-hot-toast';
import { QUERY_KEYS } from '@/app/config/constants';

const schema = z.object({
  name: z.string().min(1, 'Account name is mandatory'),
  initialBalance: z.string().min(1, 'The initial balance is mandatory'),
  type: z.enum(['CHECKING', 'INVESTMENT', 'CASH']),
  color: z.string().min(1, 'Color mandatory')
})

type FormData =z.infer<typeof schema>

export const useNewAccountModalController = ({ onCreated, defaults }: {
  onCreated: (account: Pick<BankAccount, 'id' | 'name'>) => void;
  defaults: Partial<FormData>;
}) => {

  const {
    register,
    control,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting }
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: defaults,
  })


  const queryClient = useQueryClient();
  const { mutateAsync } = useMutation({ mutationFn: bankAccountsService.create });
  const onSubmit = handleSubmit(async data => {
    try {
      const account = await mutateAsync({
        ...data,
        initialBalance: currencyStringToNumber(data.initialBalance),
      });
      toast.success('Account created successfully');
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.BANK_ACCOUNTS });
      reset();
      onCreated(account);
    } catch {
      toast.error('Could not create the account');
    }
  });

  return { register, control, errors, onSubmit, isPending: isSubmitting };
};
