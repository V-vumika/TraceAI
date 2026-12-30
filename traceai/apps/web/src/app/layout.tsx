import type { Metadata } from 'next';
import './globals.css';
import { Inter, JetBrains_Mono } from 'next/font/google';
import { cn } from '@/lib/utils';
import { Providers } from '@/components/providers';

const inter = Inter({ subsets: ['latin'], variable: '--font-inter' });
const mono = JetBrains_Mono({ subsets: ['latin'], variable: '--font-jetbrains-mono' });

export const metadata: Metadata = {
  title: 'TraceAI',
  description: 'Build, run, monitor and debug AI workflows.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning className={cn('font-sans', inter.variable, mono.variable)}>
      <head>
        {/* Restore the saved class before paint. Only the root class changes before hydration. */}
        <script dangerouslySetInnerHTML={{ __html: `
          try {
            if (localStorage.getItem('traceai-theme') === 'dark') document.documentElement.classList.add('dark');
          } catch {}
        ` }} />
      </head>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}