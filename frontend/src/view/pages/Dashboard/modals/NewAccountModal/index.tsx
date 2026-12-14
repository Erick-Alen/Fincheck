import { Modal } from '@/view/components/Modal';
import { useDashboard } from '../../components/DashboardContext/useDashboardContext';
import { NewAccountForm } from './NewAccountForm';

export const NewAccountModal = () => {
  const { isNewAccountModalOpen, closeNewAccountModal } = useDashboard();

  return (
    <Modal title='New Account' open={isNewAccountModalOpen} onClose={closeNewAccountModal}>
      <NewAccountForm onCreated={closeNewAccountModal} />
    </Modal>
  );
};
