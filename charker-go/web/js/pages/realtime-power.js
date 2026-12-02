// RealtimePowerView: a dedicated left-sidebar page for the real-time power
// feature. It reads the same rolling session history the dashboard and the
// energy page use (state.session.history), now carrying each port's voltage
// and current alongside its power, and renders per-port V/I/P readouts plus a
// live/historical curve of the selected metric. The original pages are left
// untouched; this page only consumes data they already publish.

import { html, useEffect, useLayoutEffect, useMemo, useRef, useState } from '../lib.js';
import { t, tf, currentLocale } from '../core/l10n.js';
import {
  PORTS,
  RATED_WATTS,
  telemetryPort,
  totalPower,
  isLive,
  hasReadings as portHasReadings,
  effectiveChartMaximum,
  activeProduct,
} from '../core/model.js';
import { Chip, Icon, Segmented, SlateCard, cx } from '../ui/components.js';
import { registerIcons } from '../ui/icons.js';

// ---- Constants -----------------------------------------------------------------

const PLACEHOLDER = '—';
const METRICS = ['power', 'voltage', 'current'];
const METRIC_TITLE = { power: '功率', voltage: '电压', current: '电流' };
const METRIC_UNIT = { power: 'W', voltage: 'V', current: 'A' };
// Axis ceilings per metric: power follows the charger rating; voltage/current
// use generous fixed ceilings so a single high reading does not flatten the curve.
const METRIC_CEILING = { power: RATED_WATTS, voltage: 24, current: 5 };

const portColor = (index) =>
  `color-mix(in srgb, var(--c-accent) ${(1 - index * 0.18) * 100}%, transparent)`;

const intlLocale = () => (currentLocale() === 'en' ? 'en-US' : 'zh-CN');
const formatters = new Map();
function fmtDate(ms, options) {
  const key = intlLocale() + JSON.stringify(options);
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(intlLocale(), options);
    formatters.set(key, f);
  }
  return f.format(new Date(ms));
}
const F = {
  hm: { hour: 'numeric', minute: '2-digit' },
  hms: { hour: 'numeric', minute: '2-digit', second: '2-digit' },
  hms2: { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' },
};

function pad2(n) {
  return String(n).padStart(2, '0');
}
function clock(date, seconds = true) {
  const s = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return seconds ? `${s}:${pad2(date.getSeconds())}` : s;
}

// ---- Chart helpers (mirrors the dashboard / energy charts) ---------------------

/** Monotone cubic interpolation (Swift Charts .monotone) as an SVG path. */
function monotonePath(points) {
  const n = points.length;
  if (n === 0) return '';
  if (n === 1) return `M${points[0][0]},${points[0][1]}`;
  const dx = [];
  const m = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(points[i + 1][0] - points[i][0]);
    m.push(dx[i] === 0 ? 0 : (points[i + 1][1] - points[i][1]) / dx[i]);
  }
  const tangents = [m[0]];
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) tangents.push(0);
    else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      tangents.push((w1 + w2) / (w1 / m[i - 1] + w2 / m[i]));
    }
  }
  tangents.push(m[n - 2]);
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += `C${points[i][0] + h},${points[i][1] + h * tangents[i]} ${points[i + 1][0] - h},${points[i + 1][1] - h * tangents[i + 1]} ${points[i + 1][0]},${points[i + 1][1]}`;
  }
  return d;
}

const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600];
function timeTicks(start, end, desired) {
  const span = (end - start) / 1000;
  const step = TIME_STEPS.find((s) => span / s <= desired) || TIME_STEPS[TIME_STEPS.length - 1];
  const ms = step * 1000;
  const offset = new Date(start).getTimezoneOffset() * 60000;
  const ticks = [];
  for (let v = Math.ceil((start - offset) / ms) * ms + offset; v <= end; v += ms) ticks.push(v);
  return ticks;
}

/** Nice 1/2/5 axis ticks for a ceiling. */
function niceAxisTicks(max, count = 4) {
  if (!(max > 0)) return [0];
  const raw = max / Math.max(1, count - 1);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out = [];
  for (let v = 0; v <= max + step * 1e-9; v += step) out.push(Math.round(v / step) * step);
  if (out[out.length - 1] !== max) out.push(max);
  return out;
}

/** Measures an element's box; charts lay out in CSS pixels. */
function useSize() {
  const ref = useRef(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setSize((s) => (s.width === r.width && s.height === r.height ? s : { width: r.width, height: r.height }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

let measureCtx = null;
function measureText(text, px) {
  measureCtx ||= document.createElement('canvas').getContext('2d');
  const font = getComputedStyle(document.documentElement).getPropertyValue('--font-num');
  measureCtx.font = `500 ${px}px ${font || 'sans-serif'}`;
  return measureCtx.measureText(text).width;
}

// ---- Page -----------------------------------------------------------------------

export default function RealtimePowerPage({ state }) {
  const s = state.session;
  const [metric, setMetric] = useState('power');
  const [selectedPort, setSelectedPort] = useState(null); // null = all ports
  const [hoverAt, setHoverAt] = useState(null);
  const telemetry = s.telemetry;
  const live = isLive(s) && !s.isStale;
  const history = s.history || [];
  const product = activeProduct(state);
  const ports = product.ports;

  // The chart only redraws when the metric, port or the latest sample moves.
  const lastT = history.length ? history[history.length - 1].t : 0;
  const [, setBump] = useState(0);
  useEffect(() => {
    if (!history.length) return undefined;
    const id = setInterval(() => setBump((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [history.length > 0]);

  const ceiling = METRIC_CEILING[metric] || RATED_WATTS;
  const observedMax = useMemo(() => {
    let max = 0;
    for (const sample of history) {
      const v = sampleValue(sample, metric, selectedPort);
      if (v > max) max = v;
    }
    return max;
  }, [history, metric, selectedPort, lastT]);

  const axisMax = metric === 'power' ? effectiveChartMaximum(state.prefs[`${product.id.toLowerCase()}PowerChartMaximum`] || 0, observedMax) : Math.max(ceiling, observedMax * 1.15);
  const axisTicks = niceAxisTicks(axisMax, 4);
  const unit = METRIC_UNIT[metric];

  return html`<div class="page scroll rtpower">
    <div class="page__content rtpower__content">
      <${Header} state=${state} metric=${metric} setMetric=${setMetric} selectedPort=${selectedPort} setSelectedPort=${setSelectedPort} live=${live} />
      ${telemetry
        ? html`<${ReadoutGrid} state=${state} ports=${ports} />`
        : html`<${EmptyState} live=${live} />`}
      <${ChartCard}
        history=${history}
        metric=${metric}
        selectedPort=${selectedPort}
        ceiling=${ceiling}
        axisMax=${axisMax}
        axisTicks=${axisTicks}
        unit=${unit}
        observedMax=${observedMax}
        live=${live}
        hoverAt=${hoverAt}
        setHoverAt=${setHoverAt}
        ports=${ports}
      />
    </div>
  </div>`;
}

// sampleValue pulls the chosen metric out of one history sample for the
// selected port (or the total when no port is selected).
function sampleValue(sample, metric, selectedPort) {
  if (selectedPort == null) return sample.total;
  const idx = portIndex(selectedPort);
  if (idx == null || idx >= samplePerPortLength(sample, metric)) return 0;
  if (metric === 'power') return sample.perPort?.[idx] ?? 0;
  if (metric === 'voltage') return sample.perPortVoltage?.[idx] ?? 0;
  return sample.perPortCurrent?.[idx] ?? 0;
}

function samplePerPortLength(sample, metric) {
  if (metric === 'power') return sample.perPort?.length || 0;
  if (metric === 'voltage') return sample.perPortVoltage?.length || 0;
  return sample.perPortCurrent?.length || 0;
}

const PORT_INDEX = { C1: 0, C2: 1, C3: 2, C4: 3, A1: 4, A2: 5 };
function portIndex(label) {
  return Object.prototype.hasOwnProperty.call(PORT_INDEX, label) ? PORT_INDEX[label] : null;
}

// ---- Header ---------------------------------------------------------------------

function Header({ state, metric, setMetric, selectedPort, setSelectedPort, live }) {
  const product = activeProduct(state);
  const portChoices = [{ value: null, title: t('全部端口') }, ...product.ports.map((p) => ({ value: p, title: p }))];
  return html`<div class="rtpower__header">
    <div class="rtpower__title">
      <h1 class="t-title c-primary">${t('实时功率')}</h1>
      <${Chip} text=${live ? t('正在记录') : t('暂无数据')} tone=${live ? 'neutral' : 'accent'} />
    </div>
    <div class="rtpower__controls">
      <${Segmented}
        class="rtpower__metric"
        label=${t('切换指标')}
        value=${metric}
        segments=${METRICS.map((m) => ({ value: m, title: t(METRIC_TITLE[m]) }))}
        onChange=${setMetric}
      />
      <${Segmented}
        class="rtpower__port"
        label=${t('选择端口')}
        value=${selectedPort ?? '__all__'}
        segments=${portChoices.map((p) => ({ value: p.value ?? '__all__', title: p.title }))}
        onChange=${(v) => setSelectedPort(v === '__all__' ? null : v)}
      />
    </div>
  </div>`;
}

// ---- Per-port real-time readout --------------------------------------------------

function ReadoutGrid({ state, ports }) {
  const telemetry = state.session.telemetry;
  const total = totalPower(state.session);
  return html`<${SlateCard} padding=${0} class="rtpower__readout">
    <div class="rtpower__readout-head">
      <span class="t-heading c-primary">${t('各端口实时读数')}</span>
      <span class="t-micro c-tertiary">${t('功率 = 电压 × 电流')}</span>
    </div>
    <div class="rtpower__readout-rows">
      ${ports.map((label, i) => html`<${ReadoutRow} key=${label} state=${state} label=${label} index=${i} />`)}
      <div class="rtpower__readout-row rtpower__readout-row--total">
        <span class="rtpower__row-label">${t('总输出')}</span>
        <span class="rtpower__metrics">
          <${Metric} label=${t('电流')} value=${totalCurrent(state)} unit="A" />
          <${Metric} label=${t('功率')} value=${total != null ? tf('%.1f', total) : PLACEHOLDER} unit="W" emphasis=${true} />
        </span>
      </div>
    </div>
  <///>`;
}

function ReadoutRow({ state, label, index }) {
  const telemetry = state.session.telemetry;
  const p = telemetryPort(state, label);
  const stale = state.session.isStale;
  const readings = portHasReadings(p);
  const voltage = readings ? p.voltage : null;
  const current = readings ? p.current : null;
  // Real-time power = voltage × current, as the feature requires; the device
  // also reports a power figure, shown for reference when it differs.
  const computedPower = voltage != null && current != null ? voltage * current : null;
  const reportedPower = readings ? p.power : null;
  return html`<div class=${cx('rtpower__readout-row', stale && 'is-stale')}>
    <span class="rtpower__row-label">
      <span class="rtpower__port-dot" style=${{ background: portColor(index) }}></span>
      ${label}
    </span>
    <span class="rtpower__metrics">
      <${Metric} label=${t('电压')} value=${voltage != null ? tf('%.2f', voltage) : PLACEHOLDER} unit="V" />
      <${Metric} label=${t('电流')} value=${current != null ? tf('%.2f', current) : PLACEHOLDER} unit="A" />
      <${Metric} label=${t('功率')} value=${computedPower != null ? tf('%.1f', computedPower) : PLACEHOLDER} unit="W" emphasis=${true} />
    </span>
    ${reportedPower != null && Math.abs(reportedPower - computedPower) > 0.05
      ? html`<span class="rtpower__row-note t-micro c-tertiary">设备报告 ${tf('%.1f', reportedPower)} W</span>`
      : null}
  </div>`;
}

function totalCurrent(state) {
  const ports = state.session.telemetry?.ports;
  if (!ports) return null;
  return tf('%.2f', ports.reduce((sum, p) => sum + (p.statusCode !== 0 ? p.current : 0), 0));
}

function Metric({ label, value, unit, emphasis }) {
  return html`<span class="rtpower__metric">
    <span class="t-micro c-tertiary rtpower__metric-label">${t(label)}</span>
    <span class=${cx('num rtpower__metric-value', emphasis && 'is-emphasis', value === PLACEHOLDER && 'is-placeholder')}>${value}</span>
    <span class="rtpower__metric-unit">${unit}</span>
  </span>`;
}

// ---- Chart -----------------------------------------------------------------------

function ChartCard({
  history,
  metric,
  selectedPort,
  ceiling,
  axisMax,
  axisTicks,
  unit,
  observedMax,
  live,
  hoverAt,
  setHoverAt,
  ports,
}) {
  const [ref, size] = useSize();
  const tickCount = history.length < 2 || history[history.length - 1].t - history[0].t < 150000 ? 3 : 4;
  const plot = plotFrame(size, axisTicks.map((v) => `${v} ${unit}`));
  const t0 = history[0]?.t ?? 0;
  const t1 = history[history.length - 1]?.t ?? 1;
  const span = Math.max(1, t1 - t0);
  const xOf = (ms) => plot.x + ((ms - t0) / span) * plot.w;
  const yOf = (v) => plot.y + plot.h - (Math.min(Math.max(0, v), axisMax) / axisMax) * plot.h;

  const totalPoints = history.map((s) => [xOf(s.t), yOf(sampleValue(s, metric, null))]);
  const totalPath = monotonePath(totalPoints);
  const area = totalPath ? `${totalPath}L${xOf(t1)},${plot.y + plot.h}L${xOf(t0)},${plot.y + plot.h}Z` : '';

  const portPoints = selectedPort != null
    ? history
        .filter((s) => samplePerPortLength(s, metric) > portIndex(selectedPort))
        .map((s) => [xOf(s.t), yOf(sampleValue(s, metric, selectedPort))])
    : [];
  const portPath = monotonePath(portPoints);

  const ticks = size.w ? timeTicks(t0, t1, tickCount) : [];
  const hovered = hoverAt != null && history.length
    ? history.reduce((best, s) => (Math.abs(s.t - hoverAt) < Math.abs(best.t - hoverAt) ? s : best))
    : null;

  const move = (e) => {
    const r = ref.current.getBoundingClientRect();
    const x = e.clientX - r.left - plot.x;
    setHoverAt(x >= 0 && x <= plot.w ? t0 + (x / plot.w) * span : null);
  };

  return html`<${SlateCard} padding=${16} class="rtpower__chart">
    <div class="rtpower__chart-head">
      <div class="rtpower__stack-xs">
        <span class="t-heading c-primary">${t('实时功率轨迹')}</span>
        <span class="t-micro c-tertiary">${t('指针移到图上查看任意时刻')}</span>
      </div>
    </div>
    <div class="rtpower__chart-wrap" ref=${ref} onPointerMove=${move} onPointerLeave=${() => setHoverAt(null)}>
      ${size.width
        ? html`<svg width=${size.width} height=${size.height} aria-hidden="true">
            <defs>
              <linearGradient id="rtpower-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stop-color="var(--c-accent)" stop-opacity="0.3" />
                <stop offset="1" stop-color="var(--c-accent)" stop-opacity="0.02" />
              </linearGradient>
            </defs>
            <rect x=${plot.x} y=${plot.y} width=${plot.w} height=${plot.h} rx="6" class="rtpower__plot-bg" />
            ${ticks.map((tk) => html`<line x1=${xOf(tk)} x2=${xOf(tk)} y1=${plot.y} y2=${plot.y + plot.h} class="rtpower__grid-x" />`)}
            ${axisTicks.map(
              (v) => html`<line x1=${plot.x} x2=${plot.x + plot.w} y1=${yOf(v)} y2=${yOf(v)} class="rtpower__grid-y" />
                <text x=${plot.x - 6} y=${yOf(v) + 3.5} class="rtpower__axis-label" text-anchor="end">${v}</text>`,
            )}
            <path d=${area} fill="url(#rtpower-fill)" />
            ${selectedPort != null && portPath
              ? html`<path d=${portPath} fill="none" stroke=${portColor(portIndex(selectedPort))} stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />`
              : null}
            <path d=${totalPath} fill="none" stroke="var(--c-accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
            ${history.length
              ? html`<circle cx=${xOf(t1)} cy=${yOf(sampleValue(history[history.length - 1], metric, selectedPort))} r="3" fill="var(--c-accent)" />`
              : null}
            ${ticks.map(
              (v) => html`<text x=${xOf(v)} y=${plot.y + plot.h + 14} class="rtpower__axis-label" text-anchor="middle">${clock(new Date(v), span < 150000)}</text>`,
            )}
            ${hovered
              ? html`<line x1=${xOf(hovered.t)} x2=${xOf(hovered.t)} y1=${plot.y} y2=${plot.y + plot.h} class="rtpower__crosshair" />
                  <circle cx=${xOf(hovered.t)} cy=${yOf(sampleValue(hovered, metric, selectedPort))} r="3.5" fill="var(--c-accent)" />`
              : null}
          </svg>`
        : null}
      ${hovered && size.width
        ? html`<${HoverBubble}
            anchor=${{ x: xOf(hovered.t), y: yOf(sampleValue(hovered, metric, selectedPort)) }}
            plot=${plot}
            headline=${tf('%.2f %@', sampleValue(hovered, metric, selectedPort), unit)}
            caption=${clock(new Date(hovered.t))}
            portLabel=${selectedPort}
          />`
        : null}
    </div>
    ${history.length < 2
      ? html`<div class="rtpower__chart-empty t-caption c-tertiary">
          ${live ? html`<span class="spinner"></span>` : null}
          <span>${t(live ? '正在积累曲线…' : '连接后开始记录')}</span>
        </div>`
      : null}
  <//>`;
}

function plotFrame(size, yLabels) {
  const labelWidth = Math.max(...yLabels.map((s) => measureText(s, 9)), 0);
  const left = Math.ceil(labelWidth) + 6;
  const bottom = 18;
  return { x: left, y: 6, w: Math.max(1, size.width - left), h: Math.max(1, size.height - bottom - 6) };
}

function HoverBubble({ anchor, plot, headline, caption, portLabel }) {
  const ref = useRef(null);
  const [pos, setPos] = useState(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const gap = 12;
    const fitsAbove = anchor.y - gap - h >= plot.y;
    const cx = Math.min(Math.max(anchor.x, plot.x + w / 2), plot.x + plot.w - w / 2);
    const cy = fitsAbove ? anchor.y - gap - h / 2 : Math.max(plot.y + h / 2, anchor.y);
    setPos({ left: cx - w / 2, top: cy - h / 2 });
  }, [anchor.x, anchor.y, headline]);
  return html`<div class="rtpower__bubble" ref=${ref} style=${{ left: `${pos?.left ?? 0}px`, top: `${pos?.top ?? 0}px`, opacity: pos ? 1 : 0 }}>
    <div class="num rtpower__bubble-headline">${headline}</div>
    ${portLabel ? html`<div class="t-micro c-tertiary">${portLabel}</div>` : null}
    <div class="t-micro c-tertiary">${caption}</div>
  </div>`;
}

function EmptyState({ live }) {
  return html`<${SlateCard} padding=${28}>
    <div class="rtpower__empty">
      <span class="c-accent"><${Icon} name="activity" size=${27} /></span>
      <span class="t-heading c-primary">${t('暂无数据')}</span>
      <span class="t-caption c-tertiary para">${t('连接后开始记录')}</span>
    </div>
  <//>`;
}
