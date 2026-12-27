import { confirmDeletion, exportData, requestDeletion } from './accountDeletion';
import { me } from './me';

export const usersService = {
  me,
  exportData,
  requestDeletion,
  confirmDeletion,
};
