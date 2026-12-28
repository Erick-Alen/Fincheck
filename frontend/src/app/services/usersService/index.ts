import { confirmDeletion, exportData, reactivateSelf, requestDeletion } from './accountDeletion';
import { getConnections, setPassword, unlinkConnection } from './connections';
import { me } from './me';

export const usersService = {
  me,
  exportData,
  requestDeletion,
  confirmDeletion,
  reactivateSelf,
  getConnections,
  unlinkConnection,
  setPassword,
};
