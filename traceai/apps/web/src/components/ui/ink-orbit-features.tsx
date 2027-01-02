'use client';

// Adapted from the supplied InkOrbitFeatures by @kedhareswer.
import * as React from 'react';
import { Bot, Globe, Sparkles, Webhook, Workflow } from 'lucide-react';
import { useDarkMode } from '@/components/theme-toggle';
import styles from './ink-orbit-features.module.css';

type Copy = { title: string; description: string };
type Props = {
  brand: string;
  tag: string;
  title: string;
  collaboration: Copy;
  reports: Copy;
  integrations: Copy & { tools: readonly [string, string, string, string] };
  insights: Copy;
};

export function HomeFeatures(props: Props) {
  const dark = useDarkMode();
  return <InkOrbitFeatures {...props} theme={dark ? 'dark' : 'light'} />;
}

function InkOrbitFeatures({
  theme,
  brand,
  tag,
  title,
  collaboration,
  reports,
  integrations,
  insights,
}: Props & {
  theme: 'light' | 'dark';
}) {
  const uid = 'ib' + React.useId().replace(/[^a-zA-Z0-9]/g, '');
  const section = React.useRef<HTMLElement>(null);
  const [animate, setAnimate] = React.useState(false);
  const [paused, setPaused] = React.useState(false);

  React.useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let visible = false;
    const sync = () => setAnimate(visible && !motion.matches);
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting;
      sync();
    });
    if (section.current) observer.observe(section.current);
    motion.addEventListener('change', sync);
    return () => {
      observer.disconnect();
      motion.removeEventListener('change', sync);
    };
  }, []);

  const playing = animate && !paused;
  return (
    <section
      id="features"
      ref={section}
      className={styles.root}
      data-theme={theme}
      aria-labelledby={uid + 'title'}
    >
      <header className="mb-10 text-center">
        <span className={styles.tag}>{tag}</span>
        <h2 id={uid + 'title'} className="mt-4">
          {title.split('\n').map((line) => (
            <span key={line} className="block">
              {line.split('*').map((part, index) => (
                <span className={index % 2 ? styles.muted : undefined} key={index}>
                  {part}
                </span>
              ))}
            </span>
          ))}
        </h2>
      </header>
      <div className={styles.grid}>
        <article className={styles.wide}>
          <FlowCard brand={brand} uid={uid} playing={playing} />
          <div className={styles.captions}>
            <Caption copy={collaboration} />
            <Caption copy={reports} />
          </div>
        </article>
        <article>
          <IntegrationsCard tools={integrations.tools} brand={brand} playing={playing} />
          <Caption copy={integrations} />
        </article>
        <article>
          <InsightsCard uid={uid} />
          <Caption copy={insights} />
        </article>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
        <span>Sample traces and metrics</span>
        <button
          type="button"
          hidden={!animate}
          className="rounded-md border bg-card px-3 py-2 hover:bg-muted"
          onClick={() => setPaused(!paused)}
        >
          {paused ? 'Resume animations' : 'Pause animations'}
        </button>
      </div>
    </section>
  );
}

function Caption({ copy }: { copy: Copy }) {
  return (
    <div className="min-w-0 p-6 md:p-8">
      <h3 className="text-xl font-semibold tracking-tight">{copy.title}</h3>
      <p className="mt-2">{copy.description}</p>
    </div>
  );
}

const PORTRAITS = [
  {
    hair: 'short',
    beard: true,
    glasses: false,
    skin: '#b9b4ae',
    hairC: '#2b2a29',
    shirt: '#3a3a3a',
    bg: '#d9d6d2',
  },
  {
    hair: 'long',
    beard: false,
    glasses: false,
    skin: '#d6d0c9',
    hairC: '#8d7f6c',
    shirt: '#7b7b7b',
    bg: '#e6e3df',
  },
  {
    hair: 'buzz',
    beard: false,
    glasses: true,
    skin: '#a7a19a',
    hairC: '#3d3c3a',
    shirt: '#1f1f1f',
    bg: '#cfcfcf',
  },
  {
    hair: 'bun',
    beard: false,
    glasses: true,
    skin: '#9a8f84',
    hairC: '#1e1d1c',
    shirt: '#5a5a5a',
    bg: '#dedbd6',
  },
  {
    hair: 'curly',
    beard: false,
    glasses: false,
    skin: '#7f746a',
    hairC: '#1a1918',
    shirt: '#8a8a8a',
    bg: '#d3d0cb',
  },
  {
    hair: 'side',
    beard: true,
    glasses: true,
    skin: '#c7c0b8',
    hairC: '#5b5650',
    shirt: '#2c2c2c',
    bg: '#e1ded9',
  },
];

function Portrait({ index, size = 38, uid }: { index: number; size?: number; uid: string }) {
  const p = PORTRAITS[((index % PORTRAITS.length) + PORTRAITS.length) % PORTRAITS.length]!;
  const id = uid + 'pt' + index;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={p.bg} />
          <stop offset="1" stopColor="#9d9a96" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" fill={'url(#' + id + ')'} />
      {p.hair === 'long' && <path d="M18 30c0-12 6-19 14-19s14 7 14 19v20H18z" fill={p.hairC} />}
      {p.hair === 'curly' &&
        [
          [22, 20],
          [28, 15],
          [36, 15],
          [42, 20],
          [45, 28],
          [19, 28],
        ].map(([x, y], i) => <circle key={i} cx={x} cy={y} r="7" fill={p.hairC} />)}
      <path d="M8 64c2-12 12-18 24-18s22 6 24 18z" fill={p.shirt} />
      <rect x="27.5" y="36" width="9" height="11" rx="3" fill={p.skin} />
      <path d="M27.5 44c3 2.5 6 2.5 9 0v3h-9z" fill="#000" opacity=".12" />
      <ellipse cx="32" cy="28" rx="11" ry="13" fill={p.skin} />
      {p.hair === 'short' && (
        <path d="M21 25c0-9 5-13 11-13s11 4 11 13c-2-4-6-6-11-6s-9 2-11 6z" fill={p.hairC} />
      )}
      {p.hair === 'buzz' && (
        <path
          d="M21.5 24c.5-8 5-11.5 10.5-11.5S42 16 42.5 24c-3-3-6.5-4-10.5-4s-7.5 1-10.5 4z"
          fill={p.hairC}
          opacity=".85"
        />
      )}
      {p.hair === 'bun' && (
        <>
          <circle cx="32" cy="11" r="6" fill={p.hairC} />
          <path
            d="M21 26c0-10 5-14 11-14s11 4 11 14c-2-5-6-7.5-11-7.5S23 21 21 26z"
            fill={p.hairC}
          />
        </>
      )}
      {p.hair === 'long' && (
        <path d="M21 27c0-10 5-15 11-15s11 5 11 15c-3-6-8-8-14-7-3 .5-6 3-8 7z" fill={p.hairC} />
      )}
      {p.hair === 'side' && (
        <path d="M21 26c-1-9 5-14 12-14 6 0 11 4 10 12-4-5-10-6-17-3-2 1-4 3-5 5z" fill={p.hairC} />
      )}
      {p.beard && (
        <path
          d="M21.5 30c1 9 5 12 10.5 12s9.5-3 10.5-12c-2 4-5 5-10.5 5s-8.5-1-10.5-5z"
          fill={p.hairC}
          opacity=".9"
        />
      )}
      <circle cx="27.5" cy="28" r="1.2" fill="#1a1a1a" />
      <circle cx="36.5" cy="28" r="1.2" fill="#1a1a1a" />
      {p.glasses && (
        <g fill="none" stroke="#1a1a1a" strokeWidth="1.1">
          <circle cx="27.5" cy="28" r="3.6" />
          <circle cx="36.5" cy="28" r="3.6" />
          <path d="M31.1 28h1.8" />
        </g>
      )}
      <path
        d="M29 34.5c1.8 1.2 4.2 1.2 6 0"
        fill="none"
        stroke="#1a1a1a"
        strokeWidth="1"
        strokeLinecap="round"
        opacity=".7"
      />
    </svg>
  );
}

function FlowCard({ brand, uid, playing }: { brand: string; uid: string; playing: boolean }) {
  const [reports, setReports] = React.useState(1);
  const [side, setSide] = React.useState('');
  React.useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setReports((n) => n + 1), 2800);
    return () => clearInterval(timer);
  }, [playing]);
  const team = [
    { x: 58, y: 38, name: 'Edit trigger' },
    { x: 104, y: 22, name: 'Review code' },
    { x: 150, y: 40, name: 'Test branch' },
    { x: 46, y: 92, name: 'Read output' },
    { x: 146, y: 114, name: 'Inspect run' },
  ];
  const L1 = 'M117,67 C196,67 210,100 262,100'; // out of the team node …
  const L2 = 'M117,73 C186,73 206,120 262,120'; // … into the hub chip
  const R1 = 'M378,100 C412,100 418,86 450,86'; // hub → front report sheet
  const R2 = 'M378,120 C412,120 418,134 450,134';
  const rays = uid + 'rays';
  const glow = uid + 'glow';
  return (
    <svg
      className={styles.flow}
      viewBox="0 0 640 178"
      role="img"
      aria-label={'Workflow edits pass through ' + brand + ' and produce structured run traces'}
    >
      <defs>
        <radialGradient id={glow} cx="320" cy="110" r="190" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--ib-raise)" stopOpacity="1" />
          <stop offset="1" stopColor="var(--ib-raise)" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={rays} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--ib-line-strong)" stopOpacity=".55" />
          <stop offset="1" stopColor="var(--ib-line-strong)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="640" height="178" fill={'url(#' + glow + ')'} />
      {[-62, -38, -14, 14, 38, 62].map((a, i) => (
        <path
          key={i}
          d={
            'M320,110 L' +
            (320 + Math.sin((a * Math.PI) / 180) * 260).toFixed(1) +
            ',' +
            (110 - Math.cos((a * Math.PI) / 180) * 260).toFixed(1) +
            ' L' +
            (320 + Math.sin(((a + 7) * Math.PI) / 180) * 260).toFixed(1) +
            ',' +
            (110 - Math.cos(((a + 7) * Math.PI) / 180) * 260).toFixed(1) +
            'Z'
          }
          fill={'url(#' + rays + ')'}
          opacity=".5"
        />
      ))}

      {/* team cluster */}
      <g onMouseEnter={() => setSide('left')} onMouseLeave={() => setSide('')}>
        <rect x="20" y="8" width="170" height="130" fill="transparent" />
        {team.map((m, i) => (
          <line
            key={'l' + i}
            x1={m.x}
            y1={m.y}
            x2="104"
            y2="70"
            stroke="var(--ib-line-strong)"
            strokeDasharray="2 3"
          />
        ))}
        <g transform="translate(91,57)">
          <rect width="26" height="26" rx="5" className="ib-node" />
          <g transform="translate(5,5)" style={{ color: 'var(--ib-ink)' }}>
            <Workflow size={16} />
          </g>
        </g>
        {team.map((m, i) => (
          <g key={i} className="ib-av">
            <svg
              x={m.x - 11}
              y={m.y - 11}
              width="22"
              height="22"
              viewBox="0 0 22 22"
              overflow="visible"
            >
              <clipPath id={uid + 'avc' + i}>
                <circle cx="11" cy="11" r="11" />
              </clipPath>
              <g clipPath={'url(#' + uid + 'avc' + i + ')'}>
                <Portrait index={i} size={22} uid={uid + 'f'} />
              </g>
              <circle
                cx="11"
                cy="11"
                r="10.5"
                fill="none"
                stroke="var(--ib-card)"
                strokeWidth="1.5"
              />
            </svg>
            <circle
              cx={m.x + 8}
              cy={m.y + 8}
              r="2.6"
              fill={i === 4 ? 'var(--ib-muted)' : 'var(--ib-accent)'}
              stroke="var(--ib-card)"
            />
            <g className="ib-av-tip" transform={'translate(' + m.x + ',' + (m.y - 18) + ')'}>
              <rect
                x={-m.name.length * 2.45 - 6}
                y="-9"
                width={m.name.length * 4.9 + 12}
                height="14"
                rx="2"
                fill="var(--ib-ink)"
              />
              <text
                x="0"
                y="1"
                textAnchor="middle"
                fontSize="7.5"
                fill="var(--ib-card)"
                fontFamily="var(--ib-mono)"
              >
                {m.name}
              </text>
            </g>
          </g>
        ))}
      </g>

      {/* connectors */}
      {[L1, L2].map((d, i) => (
        <path
          key={d}
          d={d}
          className={'ib-flow' + (side === 'left' ? ' ib-flow-on' : '') + (i ? ' ib-dash' : '')}
        />
      ))}
      {[R1, R2].map((d, i) => (
        <path
          key={d}
          d={d}
          className={'ib-flow' + (side === 'right' ? ' ib-flow-on' : '') + (i ? ' ib-dash' : '')}
        />
      ))}
      {playing &&
        [L1, L2, R1, R2].map((d, i) => (
          <circle key={'p' + i} r="2.2" className="ib-pkt">
            <animateMotion
              dur={2.2 + (i % 2) * 0.6 + 's'}
              begin={i * 0.35 + 's'}
              repeatCount="indefinite"
              path={d}
            />
          </circle>
        ))}

      <g transform="translate(262,88)">
        <rect x="-4" y="-4" width="124" height="52" rx="10" fill="none" stroke="var(--ib-line)" />
        <rect width="116" height="44" rx="7" className="ib-node" />
        <Workflow x={12} y={12} size={20} />
        <text x="40" y="27" fontSize="13" fontWeight="600">
          {brand}
        </text>
      </g>
      <g onMouseEnter={() => setSide('right')} onMouseLeave={() => setSide('')}>
        {[2, 1, 0].map((k) => (
          <g
            key={reports - k}
            transform={`translate(${450 + k * 12},${40 - k * 10})`}
            opacity={1 - k * 0.25}
          >
            <g className={k === 0 && playing ? styles.print : undefined}>
              <rect width="138" height="102" rx="5" className="ib-node" />
              {k === 0 && (
                <g fontSize="10" fontFamily="var(--ib-mono)">
                  <text x="12" y="20">
                    TRACE #{reports}
                  </text>
                  <path d="M12 31H126" stroke="var(--ib-line)" />
                  <text x="12" y="48">
                    input
                  </text>
                  <text x="12" y="67">
                    output
                  </text>
                  <text x="12" y="86">
                    error
                  </text>
                  <text x="82" y="48">
                    JSON
                  </text>
                  <text x="82" y="67">
                    {reports % 4 ? 'JSON' : 'null'}
                  </text>
                  <text x="82" y="86" fill={reports % 4 ? 'var(--ib-soft)' : 'var(--destructive)'}>
                    {reports % 4 ? 'null' : 'retry'}
                  </text>
                </g>
              )}
            </g>
          </g>
        ))}
      </g>
    </svg>
  );
}

const toolIcons = [Globe, Bot, Sparkles, Webhook] as const;

function IntegrationsCard({
  tools,
  brand,
  playing,
}: {
  tools: Props['integrations']['tools'];
  brand: string;
  playing: boolean;
}) {
  const [active, setActive] = React.useState(0);
  React.useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setActive((i) => (i + 1) % tools.length), 2200);
    return () => clearInterval(timer);
  }, [playing, tools.length]);

  return (
    <div className={styles.diagram}>
      <svg viewBox="0 0 360 180" role="img" aria-label={brand + ' connectors: ' + tools.join(', ')}>
        {tools.map((name, index) => {
          const Icon = toolIcons[index]!;
          const x = index % 2 ? 290 : 70;
          const y = index < 2 ? 39 : 141;
          const path = `M${x} ${y} Q180 ${y} 180 90`;
          return (
            <g key={name} className={index === active ? styles.active : styles.tool}>
              <path d={path} fill="none" stroke="currentColor" strokeDasharray="4 3" />
              {playing && index === active && (
                <circle r="3" fill="currentColor">
                  <animateMotion dur="2.2s" path={path} repeatCount="indefinite" />
                </circle>
              )}
              <rect
                x={x - 52}
                y={y - 18}
                width="104"
                height="36"
                rx="8"
                fill="var(--ib-raise)"
                stroke="currentColor"
              />
              <Icon x={x - 42} y={y - 8} size={16} />
              <text x={x - 19} y={y + 4} fontSize="12" fontFamily="var(--ib-mono)">
                {name}
              </text>
            </g>
          );
        })}
        <rect x="154" y="64" width="52" height="52" rx="12" className="ib-node" />
        <Workflow x={168} y={78} size={24} />
      </svg>
    </div>
  );
}

function chartPaths(values: number[], w: number, h: number, pad: number) {
  const n = values.length;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const pts = values.map(
    (v, i) =>
      [
        pad + (n < 2 ? 0 : (i / (n - 1)) * (w - pad * 2)),
        h - pad - ((v - lo) / span) * (h - pad * 2),
      ] as [number, number],
  );
  let line = '';
  pts.forEach(([x, y], i) => {
    if (i === 0) {
      line = 'M' + x.toFixed(1) + ',' + y.toFixed(1);
      return;
    }
    const [px, py] = pts[i - 1]!;
    const cx = (px + x) / 2;
    line +=
      ' C' +
      cx.toFixed(1) +
      ',' +
      py.toFixed(1) +
      ' ' +
      cx.toFixed(1) +
      ',' +
      y.toFixed(1) +
      ' ' +
      x.toFixed(1) +
      ',' +
      y.toFixed(1);
  });
  const area = n
    ? line +
      ' L' +
      pts[n - 1]![0].toFixed(1) +
      ',' +
      (h - pad) +
      ' L' +
      pts[0]![0].toFixed(1) +
      ',' +
      (h - pad) +
      ' Z'
    : '';
  return { line, area, points: pts };
}

const series = [
  {
    name: 'Latency',
    unit: 'ms',
    values: [180, 162, 171, 144, 150, 128, 110, 136, 128, 122, 108, 120],
  },
  {
    name: 'Tokens',
    unit: 'tokens',
    values: [420, 451, 380, 440, 518, 470, 390, 430, 470, 433, 415, 392],
  },
  { name: 'Eval score', unit: '%', values: [62, 66, 64, 71, 69, 76, 74, 81, 79, 87, 92, 98] },
];

function InsightsCard({ uid }: { uid: string }) {
  const [metric, setMetric] = React.useState(series[0]!);
  const [index, setIndex] = React.useState(metric.values.length - 1);
  const { line, area, points } = chartPaths(metric.values, 320, 96, 8);
  const [x, y] = points[index]!;
  const value = metric.values[index] + ' ' + metric.unit;
  return (
    <div className={styles.diagram}>
      <div className="flex flex-wrap gap-2 text-xs">
        {series.map((item) => (
          <button
            type="button"
            key={item.name}
            aria-pressed={metric === item}
            onClick={() => setMetric(item)}
            className="rounded-md border px-2 py-1.5 hover:bg-muted aria-pressed:bg-primary aria-pressed:text-primary-foreground"
          >
            {item.name}
          </button>
        ))}
      </div>
      <div className="relative mt-2">
        <svg viewBox="0 0 320 96" aria-hidden="true">
          <defs>
            <linearGradient id={uid + 'area'} x2="0" y2="1">
              <stop stopColor="var(--ib-accent)" stopOpacity=".24" />
              <stop offset="1" stopColor="var(--ib-accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={area} fill={`url(#${uid}area)`} />
          <path d={line} fill="none" stroke="var(--ib-accent)" strokeWidth="2" />
          <path d={`M${x} 0V96`} stroke="var(--ib-soft)" strokeDasharray="3 3" />
          <circle cx={x} cy={y} r="4" fill="var(--ib-accent)" />
        </svg>
        <input
          type="range"
          min={0}
          max={points.length - 1}
          value={index}
          aria-label={'Sample ' + metric.name}
          aria-valuetext={`Run ${index + 1}, ${value}`}
          onChange={(event) => setIndex(event.currentTarget.valueAsNumber)}
          className="absolute inset-0 size-full cursor-ew-resize opacity-0"
        />
      </div>
      <output className="font-mono text-xs">
        Run {index + 1} / {points.length} · {value}
      </output>
    </div>
  );
}
