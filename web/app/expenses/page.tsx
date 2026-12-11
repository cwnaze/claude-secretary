import type { Metadata } from 'next';
import { Expenses } from '@/components/Expenses';

export const metadata: Metadata = { title: 'Expenses · Secretary' };

export default function Page() {
  return <Expenses />;
}
