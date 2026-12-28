export type User = {
  name: string;
  email: string;
  deletedAt?: string | null;
  scheduledPurgeAt?: string | null;
};
