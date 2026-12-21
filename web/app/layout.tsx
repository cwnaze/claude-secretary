import type { Metadata } from 'next';
import './globals.css';
import { Motion } from '@/components/Motion';
import { Voice } from '@/components/Voice';
import { NowReading } from '@/components/NowReading';

export const metadata: Metadata = {
  title: 'Secretary',
  description: 'Your day, from your Obsidian vault.',
  robots: { index: false, follow: false },
  icons: {
    icon: [{ url: '/favicon.svg', type: 'image/svg+xml' }, { url: '/icon-32.png', sizes: '32x32', type: 'image/png' }, { url: '/icon-16.png', sizes: '16x16', type: 'image/png' }],
    apple: '/apple-touch-icon.png',
  },
  manifest: '/manifest.webmanifest',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="bronze" data-mode="system" suppressHydrationWarning>
      <head>
        {/* Sets data-theme / data-mode before first paint so a saved theme never flashes. */}
        {/* eslint-disable-next-line @next/next/no-sync-scripts */}
        {/* theme-color follows the active palette's ground (set by theme-init.js on every look change). */}
        <meta name="theme-color" content="#110e0b" />
        <script src="/theme-init.js" />
        <link rel="preload" href="/fonts/archivo-latin-900-normal.woff2" as="font" type="font/woff2" crossOrigin="" />
        <link rel="preload" href="/fonts/archivo-latin-500-normal.woff2" as="font" type="font/woff2" crossOrigin="" />
      </head>
      <body>{children}<Motion /><NowReading /><Voice /></body>
    </html>
  );
}
