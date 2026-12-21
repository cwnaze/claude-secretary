import type { Metadata } from 'next';
import { News } from '@/components/News';

export const metadata: Metadata = { title: 'News · Secretary' };

export default function Page() {
  return <News />;
}
