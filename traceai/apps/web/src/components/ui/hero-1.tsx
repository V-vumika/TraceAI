import Image from 'next/image';
import Link from 'next/link';
import { ArrowUpRight, Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';

type HeroProps = {
  title: string;
  subtitle: string;
  eyebrow: string;
  ctaLabel: string;
  ctaHref: string;
  children?: ReactNode;
};

export function Hero({ title, subtitle, eyebrow, ctaLabel, ctaHref, children }: HeroProps) {
  return (
    <section className="relative isolate overflow-hidden pt-14 pb-32 text-center [perspective:2000px] lg:pt-24">
      <Image
        src="/hero-nebula.jpg"
        alt=""
        fill
        unoptimized
        className="pointer-events-none -z-20 object-cover opacity-15 [mask-image:linear-gradient(transparent,black_65%,transparent)] dark:opacity-25"
      />
      <div className="relative z-10 mx-auto max-w-6xl px-5">
        <span className="inline-flex items-center gap-2 rounded-full border bg-card/70 px-4 py-2 text-sm font-medium backdrop-blur-sm motion-safe:animate-fade-in">
          <Sparkles aria-hidden="true" className="size-4" />{eyebrow}
        </span>
        <h1 className="mt-7 text-[clamp(2.5rem,8vw,6.75rem)] leading-[1.05] font-semibold tracking-tight text-balance motion-safe:animate-fade-in">
          {title}
        </h1>
        <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-balance md:text-xl motion-safe:animate-fade-in">
          {subtitle}
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3 motion-safe:animate-fade-up">
          <Button asChild className="h-11 rounded-md bg-foreground px-5 text-sm font-medium normal-case tracking-normal text-background hover:bg-foreground/85">
            <Link href={ctaHref}>{ctaLabel} <ArrowUpRight aria-hidden="true" /></Link>
          </Button>
          {children}
        </div>
      </div>
      {/* Bottom Fade */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-28 motion-safe:animate-fade-up after:absolute after:inset-0 after:z-50 after:bg-linear-to-t after:from-[var(--surface,var(--background))] after:from-10% after:to-transparent"
      />
    </section>
  );
}
