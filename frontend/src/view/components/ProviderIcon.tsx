import type { OAuthProviderSlug } from '@/app/services/authService/providers';

type ProviderIconProps = {
  provider: OAuthProviderSlug;
  className?: string;
};

export function ProviderIcon({ provider, className = 'w-5 h-5 shrink-0' }: ProviderIconProps) {
  if (provider === 'google') {
    return (
      <svg aria-hidden='true' viewBox='0 0 24 24' className={className}>
        <path
          fill='#4285F4'
          d='M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47a5.54 5.54 0 0 1-2.4 3.63v3.02h3.88c2.27-2.09 3.54-5.17 3.54-8.89Z'
        />
        <path
          fill='#34A853'
          d='M12 24c3.24 0 5.95-1.07 7.94-2.91l-3.88-3.02c-1.07.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.96H1.28v3.12A12 12 0 0 0 12 24Z'
        />
        <path
          fill='#FBBC05'
          d='M5.28 14.26A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.38-2.26V6.62H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.38l4-3.12Z'
        />
        <path
          fill='#EA4335'
          d='M12 4.77c1.76 0 3.34.61 4.59 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.62l4 3.12c.95-2.85 3.6-4.97 6.72-4.97Z'
        />
      </svg>
    );
  }

  return (
    <svg aria-hidden='true' viewBox='0 0 21 21' className={className}>
      <rect x='1' y='1' width='9' height='9' fill='#F25022' />
      <rect x='11' y='1' width='9' height='9' fill='#7FBA00' />
      <rect x='1' y='11' width='9' height='9' fill='#00A4EF' />
      <rect x='11' y='11' width='9' height='9' fill='#FFB900' />
    </svg>
  );
}
