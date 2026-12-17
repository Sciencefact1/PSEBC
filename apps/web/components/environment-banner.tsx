'use client';
import useSWR from 'swr';
import { fetcher } from '@/lib/api';

/** A strip across the top of every screen on any server that isn't production, so test data is never mistaken for real. */
export function EnvironmentBanner() {
  const { data } = useSWR<{ environment: string }>('/environment', fetcher, { revalidateOnFocus: false, revalidateIfStale: false, dedupingInterval: 10 * 60_000 });
  if (!data || data.environment === 'production') return null;
  return (
    <div className="env-banner" role="note">
      {data.environment === 'development' ? 'Development' : data.environment} — test data only. Changes here never reach the live app.
    </div>
  );
}
