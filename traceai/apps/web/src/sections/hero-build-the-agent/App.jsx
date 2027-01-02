'use client';
import { useState, useEffect, useRef } from 'react';
import workflows from './workflows.json';
import Link from 'next/link';
const art = {};
art['gemini'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/gemini.svg';
art['gmail'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/gmail.svg';
art['supabase'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/supabase.svg';
art['google-drive'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/google-drive.svg';
art['http-request'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/http-request.svg';
art['outlook'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/outlook.svg';
art['x'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/x.svg';
art['shopify'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/shopify.svg';
art['track-time-saved'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/track-time-saved.svg';
art['data-table'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/data-table.svg';
art['openai'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/openai.svg';
art['nyt'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/nyt.svg';
art['code'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/code.svg';
art['telegram'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/telegram.svg';
art['notion'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/notion.svg';
art['zendesk'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/zendesk.svg';
art['jira'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/jira.svg';
art['rabbitmq'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/rabbitmq.svg';
art['google-sheets'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/google-sheets.svg';
art['email-trigger'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/email-trigger.svg';
art['kafka'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/kafka.svg';
art['anthropic'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/anthropic.svg';
art['linkedin'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/linkedin.svg';
art['slack'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/slack.svg';
art['ai-agent'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/ai-agent.svg';
art['webhook'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/webhook.svg';
art['merge'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/merge.svg';
art['cnn'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/cnn.svg';
art['postgresql'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/postgresql.svg';
art['airtable'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/airtable.svg';
art['hubspot'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/hubspot.svg';
art['pagerduty'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/pagerduty.svg';
art['linear'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/linear.svg';
art['trello'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/trello.svg';
art['twilio'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/twilio.svg';
art.wait =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/wait.svg';
art['send-mail'] =
  'https://assets.21st.dev/42nd/studio/d1468f219dfbabbaf12b8a134da3903633101254d1dba2ef33fa90ac685451b6/assets/send-mail.svg';
const samplePrompt =
  'When a refund request comes in, look up the order. Then ask me in Slack whether to refund it or open a ticket.';
function Node({ reduced, n, x, y, w, incoming, outgoing, delay, onHover }) {
  const ref = useRef(null);
  const icon = useRef(null);
  useEffect(() => {
    if (reduced) return;
    let frame;
    let ox = 0,
      oy = 0;
    const pointer = { x: -999, y: -999 };
    function move(e) {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
    }
    window.addEventListener('mousemove', move);
    function tick() {
      if (ref.current && icon.current) {
        const r = ref.current.getBoundingClientRect();
        let dx = pointer.x - (r.x + r.width / 2),
          dy = pointer.y - (r.y + r.height / 2),
          d = Math.hypot(dx, dy);
        let a = d < 180 ? 0.25 * (1 - d / 180) : 0;
        ox += (dx * a - ox) * 0.14;
        oy += (dy * a - oy) * 0.14;
        icon.current.style.transform = `translate(${ox}px,${oy}px)`;
      }
      frame = requestAnimationFrame(tick);
    }
    tick();
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('mousemove', move);
    };
  }, [reduced]);
  return (
    <div
      ref={ref}
      data-node-id={n.id}
      className={'node ' + n.kind + (n.trigger ? ' trigger' : '')}
      style={{ left: x, top: y, width: w, animationDelay: delay + 's' }}
      onMouseEnter={() => onHover(n.id)}
      onMouseLeave={() => onHover(null)}
    >
      <div className="nodebox" />
      {/* Captured SVG icons need their original dimensions and pointer transforms. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        ref={icon}
        className={'nodeicon ' + (n.kind === 'tool' ? 'toolicon' : '')}
        src={art[n.icon]}
        draggable="false"
        alt=""
      />
      {incoming && <i className="socket left" />}
      {outgoing && <i className="socket right" />}
      {n.kind === 'agent' && (
        <>
          {[12.5, 37.5, 62.5, 87.5].map((p) => (
            <i className="diamond" key={p} style={{ left: p + '%' }} />
          ))}
          {(n.id === 'triage' ? [12.5, 37.5, 62.5, 87.5] : [37.5]).map((p) => (
            <span key={p} className="emptytool" style={{ left: p + '%' }} />
          ))}
        </>
      )}
      <p className="caption">{n.title}</p>
    </div>
  );
}
function Workflow({ reduced }) {
  const [preset, setPreset] = useState(0),
    [step, setStep] = useState(0),
    [phase, setPhase] = useState(reduced ? 'graph' : 'prompt'),
    [typed, setTyped] = useState(0),
    [manual, setManual] = useState(false),
    [hover, setHover] = useState(null),
    [dragPan, setDragPan] = useState(null),
    [width, setWidth] = useState(window.innerWidth);
  const drag = useRef(null);
  const [dragging, setDragging] = useState(false);
  const graph = workflows[preset];
  const mobile = width < 768;
  const scale = mobile ? 0.8 : Math.min(width / 1440, 1920 / 1440);
  const pitch = mobile ? 40 : 52.5;
  const extra = 113.68;
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useEffect(() => {
    if (reduced) return;
    const start = performance.now();
    const t = setInterval(() => {
      let elapsed = performance.now() - start;
      setTyped(Math.max(0, Math.floor((elapsed - 1200) / 25)));
      if (elapsed > 5000) {
        setPhase('graph');
        clearInterval(t);
      } else if (elapsed > 4350) setPhase('morph');
    }, 25);
    return () => clearInterval(t);
  }, [reduced]);
  useEffect(() => {
    if (phase !== 'exit') return;
    const reset = setTimeout(
      () => {
        setPreset((p) => (p + 1) % workflows.length);
        setStep(0);
        setDragPan(null);
        setManual(false);
        setPhase('graph');
      },
      reduced ? 0 : 900,
    );
    return () => clearTimeout(reset);
  }, [phase, reduced]);
  useEffect(() => {
    if (phase !== 'graph' || manual || reduced) return;
    const timer = setTimeout(() => setPhase('exit'), 8700);
    return () => clearTimeout(timer);
  }, [phase, preset, manual, reduced]);
  const hasAgent = graph.nodes.some((n) => n.kind === 'agent');
  const centerY = preset === 0 ? 146 : 195;
  const last = step === graph.views.length - 1;
  const col = graph.views[step];
  const pan =
    dragPan ??
    (step === 0
      ? -(hasAgent ? 101.16 : 161)
      : -(hasAgent ? 101.16 : 161) +
        (Math.min(
          graph.nodes.filter((n) => n.kind !== 'tool').at(-1).column,
          col + (hasAgent ? 20 : 16),
        ) -
          16) *
          pitch);
  function pos(n) {
    return {
      x: n.column * pitch + (hasAgent && n.column > 8 ? extra : 0) + 24,
      y: n.lane * 98 - 36,
      w: n.kind === 'agent' ? 185.68 : 72,
    };
  }
  const end = step === 0 ? 16 : Math.min(100, col + (hasAgent ? 20 : 16));
  const visible = graph.nodes.filter((n) => (manual ? n.column <= end : n.column <= 16));
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  function advance() {
    if (phase !== 'graph') return;
    setManual(true);
    setDragPan(null);
    if (last) setPhase('exit');
    else setStep((s) => s + 1);
  }
  function down(e) {
    if (!mobile || phase !== 'graph' || e.target.closest('button')) return;
    setDragging(true);
    drag.current = { x: e.clientX, pan };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function moving(e) {
    if (drag.current) {
      setManual(true);
      setDragPan(Math.max(-101.16, drag.current.pan + (drag.current.x - e.clientX) / scale));
    }
  }
  function up(e) {
    if (!drag.current) return;
    let d = drag.current.x - e.clientX;
    if (Math.abs(d) > 72) {
      setStep((s) => Math.min(graph.views.length - 1, Math.max(0, s + (d > 0 ? 1 : -1))));
    }
    setDragPan(null);
    drag.current = null;
    setDragging(false);
  }
  return (
    <div
      className="band"
      style={{ height: mobile ? 420.8 : 433.6 * scale }}
      onPointerDown={down}
      onPointerMove={moving}
      onPointerUp={up}
      onPointerCancel={up}
    >
      {(phase === 'prompt' || phase === 'morph') && (
        <div className={'prompt ' + (phase === 'morph' ? 'morph' : '')}>
          <div className="field">
            <p>
              {samplePrompt.slice(0, typed)}
              <span className="caret" />
            </p>
            <div className="promptactions">
              ♧　♩ <span>↑</span>
            </div>
          </div>
          <div className="tags">
            {['Process invoice', 'Knowledge assistant', 'Daily News Digest'].map((s) => (
              <span key={s}>{s}</span>
            ))}
          </div>
        </div>
      )}
      {phase !== 'prompt' && phase !== 'morph' && (
        <>
          <div
            className={'stage ' + (phase === 'exit' ? 'exit' : '')}
            key={preset}
            style={{
              transform: `translate(${-pan * scale}px,${centerY * scale}px) scale(${scale})`,
              transition: dragging ? 'none' : undefined,
            }}
          >
            <svg className="wires">
              {graph.edges.map((e, i) => {
                const a = nodes.get(e.fr),
                  b = nodes.get(e.to);
                if (!a || !b || !visible.includes(a) || !visible.includes(b)) return null;
                const ap = pos(a),
                  bp = pos(b),
                  tool = e.slot !== undefined;
                const x = tool ? ap.x + ap.w * [0.125, 0.375, 0.625, 0.875][e.slot] : ap.x + ap.w,
                  y = tool ? ap.y + 72 : ap.y + 36,
                  xx = tool ? bp.x + 36 : bp.x,
                  yy = tool ? bp.y : bp.y + 36;
                return (
                  <path
                    key={i}
                    className={
                      (tool ? 'dashed ' : '') + (hover === a.id || hover === b.id ? 'lit' : '')
                    }
                    style={{ animationDelay: (i % 5) * 0.15 + 's' }}
                    d={
                      tool
                        ? `M${x} ${y} C${x} ${y + 60},${xx} ${yy - 60},${xx} ${yy}`
                        : `M${x} ${y} C${x + 65} ${y},${xx - 65} ${yy},${xx} ${yy}`
                    }
                  />
                );
              })}
              <path
                d={`M${pos(visible.filter((n) => n.kind !== 'tool').at(-1)).x + 72} 0 H${pan + 1300}`}
              />
            </svg>
            {visible.map((n, i) => {
              const p = pos(n);
              return (
                <Node
                  reduced={reduced}
                  key={n.id}
                  n={n}
                  {...p}
                  incoming={graph.edges.some((e) => e.to === n.id && e.slot === undefined)}
                  outgoing={graph.edges.some((e) => e.fr === n.id && e.slot === undefined)}
                  delay={manual ? 0 : Math.min(i * 0.15, 1.2)}
                  onHover={setHover}
                />
              );
            })}
          </div>
          <button
            type="button"
            className="terminal"
            style={{ top: centerY * scale }}
            onClick={advance}
            aria-label={last ? 'Next workflow' : 'Reveal more of the workflow'}
          >
            <span>{last ? '→' : '+'}</span>
            <i>Click here</i>
          </button>
        </>
      )}
    </div>
  );
}
export default function App() {
  const [reduced, setReduced] = useState(
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  return (
    <section id="hero" aria-label="TraceAI workflow overview">
      <svg className="dotgrid" aria-hidden="true">
        <defs>
          <pattern
            id="dots"
            x="50%"
            y="0"
            width="18"
            height="18"
            patternUnits="userSpaceOnUse"
            patternTransform="translate(-9 0)"
          >
            <circle cx="9" cy="9" r="1.5" fill="#d8d8d8" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#dots)" />
      </svg>
      <div className="heading">
        <h1>
          <span>Build your agent.</span>
          <br />
          <span>Understand each decision.</span>
        </h1>
        <p>
          TraceAI brings AI workflows and run traces together.{' '}
          <br />
          Open a step to inspect its inputs, outputs, and errors.
        </p>
        <div className="ctas">
          <Link className="pill pink" href="/signup">
            Get started<span aria-hidden="true">&#8594;</span>
          </Link>
          <Link className="pill grey" href="/workflows">
            Open workflows<span aria-hidden="true">&#8594;</span>
          </Link>
        </div>
      </div>
      <Workflow key={String(reduced)} reduced={reduced} />
    </section>
  );
}
