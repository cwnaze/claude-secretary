import type { Metadata } from 'next';
import { Study } from '@/components/Study';

export const metadata: Metadata = { title: 'Study · Secretary' };

export default function Page() {
  return <Study />;
}
