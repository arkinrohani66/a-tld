import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'پنل مدیریت تی‌ال‌دی',
  description: 'بررسی احراز هویت و تأیید ناوگان',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="fa" dir="rtl">
      <body>
        <div
          style={{
            margin: 0,
            minHeight: '100vh',
            fontFamily: 'Vazirmatn, Tahoma, system-ui, sans-serif',
            background: '#f6f7f9',
            color: '#15181d',
          }}
        >
          {children}
        </div>
      </body>
    </html>
  );
}
