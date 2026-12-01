import type { Metadata } from 'next';
import localFont from 'next/font/local';
import './globals.css';

// Newsreader, Plus Jakarta Sans and JetBrains Mono (Google Fonts, OFL), self-hosted so builds never depend on a network fetch.
const newsreader = localFont({
  src: [
    { path: '../fonts/newsreader-latin-400-normal.woff2', weight: '400' },
    { path: '../fonts/newsreader-latin-500-normal.woff2', weight: '500' },
  ],
  variable: '--font-newsreader',
  display: 'swap',
});
const jakarta = localFont({
  src: [
    { path: '../fonts/plus-jakarta-sans-latin-400-normal.woff2', weight: '400' },
    { path: '../fonts/plus-jakarta-sans-latin-500-normal.woff2', weight: '500' },
    { path: '../fonts/plus-jakarta-sans-latin-600-normal.woff2', weight: '600' },
  ],
  variable: '--font-jakarta',
  display: 'swap',
});
const jetbrains = localFont({
  src: [
    { path: '../fonts/jetbrains-mono-latin-400-normal.woff2', weight: '400' },
    { path: '../fonts/jetbrains-mono-latin-500-normal.woff2', weight: '500' },
  ],
  variable: '--font-jetbrains',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'Glowleaf · Creator Operations',
  description: 'Creator outreach, fee negotiation and exception escalation for Glowleaf, Mumbai.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${newsreader.variable} ${jakarta.variable} ${jetbrains.variable}`}>
      <body className="min-h-screen bg-canvas text-ink">{children}</body>
    </html>
  );
}
