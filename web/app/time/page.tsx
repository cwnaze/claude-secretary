import type { Metadata } from 'next';
import { Time } from '@/components/Time';

export const metadata: Metadata = { title: 'Time · Secretary' };

export default function Page() {
  return <Time />;
}
