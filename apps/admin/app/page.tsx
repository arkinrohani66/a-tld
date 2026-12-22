import Link from 'next/link';

import { TldLogo } from './logo';

export const metadata = { title: 'داشبورد — پنل مدیریت' };

const CARDS = [
  { href: '/kyc', title: 'صف احراز هویت', body: 'بررسی مدارک و تأیید یا رد پرونده‌های احراز هویت.' },
  { href: '/fleet', title: 'تأیید ناوگان', body: 'بررسی مدارک خودرو و تریلر و تأیید یا بازگرداندن آن‌ها.' },
  { href: '/reviews', title: 'تاریخچه بررسی‌ها', body: 'فهرست تصمیم‌های ثبت‌شده کارکنان.' },
  { href: '/disputes', title: 'صف اختلاف‌ها', body: 'بررسی اختلاف‌ها، دفتر حسابداری و ثبت تصمیم داوری.' },
  { href: '/users', title: 'کاربران', body: 'آخرین کاربران پلتفرم با نقش و وضعیت آن‌ها.' },
  { href: '/loads', title: 'بارها', body: 'آخرین بارهای ثبت‌شده با مسیر، کرایه و وضعیت.' },
  { href: '/trips', title: 'سفرها', body: 'آخرین سفرهای پلتفرم و وضعیت آن‌ها.' },
  { href: '/live', title: 'سفرهای زنده', body: 'سفرهایی که همین حالا در مسیر یا رسیده‌اند.' },
  { href: '/notifications', title: 'اعلان‌ها و صف Outbox', body: 'اعلان‌های درون‌برنامه‌ای و وضعیت صف ارسال.' },
  { href: '/audit', title: 'گزارش Audit', body: 'ردپای فقط-افزودنی تغییرات حساس پلتفرم.' },
  { href: '/finance', title: 'مالی', body: 'خلاصه Escrow، دفترکل و وضعیت تسویه‌ها.' },
  { href: '/config', title: 'پیکربندی', body: 'نرخ کارمزد و مالیات پلتفرم و تاریخچه تغییرات.' },
];

export default function DashboardPage() {
  return (
    <main style={{ maxWidth: 880, margin: '0 auto', padding: 24 }}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <TldLogo size={72} />
        <div>
          <h1 style={{ fontSize: 22, margin: 0 }}>پنل مدیریت باربری</h1>
          <p style={{ color: '#5b6270', margin: '6px 0 0' }}>TLD — ترابری لجستیک دیجیتال</p>
        </div>
      </header>
      <p style={{ color: '#5b6270', marginTop: 16 }}>از این بخش پرونده‌های در انتظار بررسی را انتخاب کنید.</p>
      <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 12 }}>
        {CARDS.map((card) => (
          <li key={card.href} style={{ background: '#fff', borderRadius: 12, padding: 16 }}>
            <Link href={card.href} style={{ fontWeight: 700, color: '#14532d' }}>
              {card.title}
            </Link>
            <p style={{ margin: '8px 0 0', color: '#5b6270' }}>{card.body}</p>
          </li>
        ))}
      </ul>
    </main>
  );
}
