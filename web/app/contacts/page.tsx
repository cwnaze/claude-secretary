import type { Metadata } from 'next';
import { Contacts } from '@/components/Contacts';

export const metadata: Metadata = { title: 'Contacts · Secretary' };

export default function Page() {
  return <Contacts />;
}
