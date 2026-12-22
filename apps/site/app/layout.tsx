import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { SITE } from '../content';
import './globals.css';

export const metadata: Metadata = {
  title: SITE.metaTitle,
  description: SITE.metaDescription,
  applicationName: SITE.name,
  openGraph: {
    title: SITE.metaTitle,
    description: SITE.metaDescription,
    siteName: SITE.name,
    locale: 'fa_IR',
    type: 'website',
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="fa" dir="rtl">
      <body>{children}</body>
    </html>
  );
}
