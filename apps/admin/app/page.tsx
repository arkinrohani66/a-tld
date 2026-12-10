import Link from 'next/link';

export const metadata = { title: 'داشبورد — پنل مدیریت' };

const CARDS = [
  { href: '/kyc', title: 'صف احراز هویت', body: 'بررسی مدارک و تأیید یا رد پرونده‌های احراز هویت.' },
  { href: '/fleet', title: 'تأیید ناوگان', body: 'بررسی مدارک خودرو و تریلر و تأیید یا بازگرداندن آن‌ها.' },
  { href: '/reviews', title: 'تاریخچه بررسی‌ها', body: 'فهرست تصمیم‌های ثبت‌شده کارکنان.' },
  { href: '/disputes', title: 'صف اختلاف‌ها', body: 'بررسی اختلاف‌ها، دفتر حسابداری و ثبت تصمیم داوری.' },
];

export default function DashboardPage() {
  return (
    <main style={{ maxWidth: 880, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 22 }}>پنل مدیریت باربری</h1>
      <p style={{ color: '#5b6270' }}>از این بخش پرونده‌های در انتظار بررسی را انتخاب کنید.</p>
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
