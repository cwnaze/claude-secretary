import type { Metadata } from 'next';
import { Inbox } from '@/components/Inbox';

export const metadata: Metadata = { title: 'Inbox · Secretary' };

export default function Page() {
  return <Inbox />;
}
