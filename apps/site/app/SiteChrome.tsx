import Link from 'next/link';

/**
 * The header and footer shared by every page of the site.
 *
 * Server components: the only interactive part is the ScrollEffects client,
 * mounted by each page.
 */

const LINKS = [
  { href: '/shippers', label: 'صاحبان بار' },
  { href: '/drivers', label: 'رانندگان' },
  { href: '/tracking', label: 'رهگیری' },
  { href: '/trust', label: 'اعتماد' },
];

export function SiteHeader() {
  return (
    <header className="nav">
      <Link href="/" className="nav-mark" aria-label="TLD — صفحهٔ اصلی">
        <span className="nav-logo-chip">
          {/* The official navy logo tile; the chip keeps its rounded corners. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/tld-logo.jpg" alt="TLD" className="nav-logo" />
        </span>
      </Link>
      <nav className="nav-links" aria-label="بخش‌ها">
        {LINKS.map((link) => (
          <Link key={link.href} href={link.href}>
            {link.label}
          </Link>
        ))}
      </nav>
      <Link className="nav-cta" href="/#start">
        ثبت بار
      </Link>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="footer">
      <span>TLD · ترابری لجستیک دیجیتال</span>
      <span className="footer-tagline">TLD · بار سنگین، مسیر روشن.</span>
      <span>© ۱۴۰۵</span>
    </footer>
  );
}
