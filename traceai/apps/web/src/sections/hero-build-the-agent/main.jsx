'use client';

import dynamic from 'next/dynamic';
import './style.css';

const HeroBuildTheAgent = dynamic(() => import('./App.jsx'), {
  ssr: false,
  loading: () => <div id="hero" aria-hidden="true" />,
});

export default function HomepageHero() {
  return (
    <div className="hero-build-the-agent-root" style={{ isolation: 'isolate' }}>
      <HeroBuildTheAgent />
    </div>
  );
}
