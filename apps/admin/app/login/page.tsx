import Link from 'next/link';

export const metadata = { title: 'ورود کارکنان — پنل مدیریت' };

/**
 * The 4-A login shell: a staff member pastes an access token, the session route
 * proves it against `/api/me` and keeps it in an httpOnly cookie. Until that
 * succeeds no panel page is reachable.
 */
export default function LoginPage() {
  return (
    <main style={{ maxWidth: 420, margin: '12vh auto', padding: 24, background: '#fff', borderRadius: 12 }}>
      <h1 style={{ fontSize: 20 }}>ورود کارکنان</h1>
      <p style={{ color: '#5b6270', lineHeight: 1.9 }}>
        توکن دسترسی خود را وارد کنید. توکن فقط برای بررسی هویت کارمند استفاده می‌شود و در کوکی محافظت‌شده نگه داشته می‌شود.
      </p>
      <form action="/api/session" method="post" encType="application/x-www-form-urlencoded">
        <label htmlFor="token" style={{ display: 'block', marginBottom: 8 }}>
          توکن دسترسی
        </label>
        <input
          id="token"
          name="token"
          type="password"
          dir="ltr"
          autoComplete="off"
          required
          style={{ width: '100%', padding: 10, border: '1px solid #d3d7de', borderRadius: 8 }}
        />
        <button type="submit" style={{ marginTop: 16, width: '100%', padding: 12, border: 0, borderRadius: 8, background: '#14532d', color: '#fff' }}>
          ورود به پنل
        </button>
      </form>
      <p style={{ marginTop: 16, fontSize: 13, color: '#4b5563' }}>
        ورود با رمز یا کد یک‌بارمصرف در نسخه بعدی اضافه می‌شود. <Link href="/contracts">وضعیت قراردادها</Link>
      </p>
    </main>
  );
}
