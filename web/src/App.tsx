import { Component, ReactNode, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { FitContext, ScreenView } from './screens';

// ---------- Data shape (mirrors server/Program.cs) ----------

export type PatientStatus = 'inside' | 'next' | 'waiting';
export interface Patient { hospitalNo: string; time: string; status: PatientStatus }
export interface ScheduleDay { day: string; slots: string[] }
export interface Doctor {
  code: string;
  name: string;
  department: string;
  qualification: string;
  photoUrl: string;
  schedule: ScheduleDay[];
}
export interface DisplayData {
  room: string;
  hospitalName: string;
  doctor: Doctor | null;
  patients: Patient[];
  doctors: Doctor[];
}
interface Envelope {
  display: DisplayData;
  stale: boolean;
  updatedAtMs: number;
  serverTimeMs: number;
  utcOffsetMinutes: number;
  refreshSeconds: number;
  nowCallingSeconds: number;
}

export type ScreenName = 'patients' | 'schedule' | 'doctors' | 'welcome' | 'calling';
export type Layout = 'wide' | 'tall';

/** Optional fixed sizes from the link; anything left undefined auto-sizes. */
export interface SizeInputs {
  photoWidth?: number;
  photoHeight?: number;
  doctorFont?: number;
  roomFont?: number;
}
interface LinkInputs extends SizeInputs { hosp: string; roomno: string }

export interface ClockInfo { serverSkewMs: number; utcOffsetMinutes: number }
export interface FeedStatus { live: boolean; updatedAtMs: number }

// ---------- Link inputs ----------

const ID_PATTERN = /^[A-Za-z0-9_-]{1,20}$/;
const DEFAULT_REFRESH_SECONDS = 10;
const DEFAULT_NOW_CALLING_SECONDS = 8;
const FETCH_TIMEOUT_MS = 8000;
const IST_OFFSET_MINUTES = 330;

function cleanId(value: string | null): string {
  const trimmed = (value || '').trim();
  return ID_PATTERN.test(trimmed) ? trimmed : '';
}

function cleanSize(value: string | null, min: number, max: number): number | undefined {
  const n = parseInt(value || '', 10);
  return isFinite(n) && n >= min && n <= max ? n : undefined;
}

export function readLinkInputs(search: string): LinkInputs {
  const q = new URLSearchParams(search);
  return {
    hosp: cleanId(q.get('hosp')),
    roomno: cleanId(q.get('roomno')),
    photoWidth: cleanSize(q.get('width'), 40, 4000),
    photoHeight: cleanSize(q.get('height'), 40, 4000),
    doctorFont: cleanSize(q.get('doctor'), 12, 400),
    roomFont: cleanSize(q.get('room'), 12, 600),
  };
}

// ---------- Data feed ----------

/** AbortController is missing on older TV browsers, so time out with a race instead. */
function fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    fetch(url, { cache: 'no-store', credentials: 'same-origin' })
      .then((res) => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then((json) => { clearTimeout(timer); resolve(json as T); })
      .catch((err) => { clearTimeout(timer); reject(err); });
  });
}

function isEnvelope(value: unknown): value is Envelope {
  const v = value as Envelope | null;
  return !!v && typeof v === 'object' && !!v.display && Array.isArray(v.display.patients) && Array.isArray(v.display.doctors);
}

interface FeedState { envelope: Envelope | null; live: boolean; receivedAtMs: number }

/** Polls the server; on any failure keeps showing the last good data. */
function useDisplayFeed(hosp: string, roomno: string): FeedState {
  const [state, setState] = useState<FeedState>({ envelope: null, live: true, receivedAtMs: 0 });

  useEffect(() => {
    if (!hosp || !roomno) return;
    let cancelled = false;
    let timer: number | undefined;
    let refreshMs = DEFAULT_REFRESH_SECONDS * 1000;
    const url = '/api/display?hosp=' + encodeURIComponent(hosp) + '&roomno=' + encodeURIComponent(roomno);

    function schedule() {
      if (!cancelled) timer = window.setTimeout(tick, refreshMs);
    }

    function tick() {
      fetchJson<unknown>(url, FETCH_TIMEOUT_MS)
        .then((json) => {
          if (cancelled) return;
          if (!isEnvelope(json)) throw new Error('bad shape');
          refreshMs = (json.refreshSeconds || DEFAULT_REFRESH_SECONDS) * 1000;
          setState({ envelope: json, live: !json.stale, receivedAtMs: Date.now() });
        })
        .catch(() => {
          if (!cancelled) setState((prev) => ({ envelope: prev.envelope, live: false, receivedAtMs: prev.receivedAtMs }));
        })
        .then(schedule);
    }

    tick();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [hosp, roomno]);

  return state;
}

// ---------- Screen choice ----------

export function pickScreen(display: DisplayData | null): ScreenName {
  if (!display) return 'welcome';
  if (display.doctor && display.patients.length > 0) return 'patients';
  if (display.doctor) return 'schedule';
  if (display.doctors.length > 0) return 'doctors';
  return 'welcome';
}

function insideNumbers(display: DisplayData | null): string[] {
  return display ? display.patients.filter((p) => p.status === 'inside').map((p) => p.hospitalNo) : [];
}

/**
 * Returns the hospital number of a patient who has just gone inside, for a few seconds;
 * otherwise ''. With two inside, it is the newly added one that is announced.
 */
function useNowCalling(display: DisplayData | null, seconds: number): string {
  const inside = insideNumbers(display);
  const insideKey = inside.join('|');
  const hasData = display !== null;
  const previous = useRef<string[] | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const [calling, setCalling] = useState('');

  useEffect(() => {
    if (!hasData) return;
    const before = previous.current;
    previous.current = inside;
    // No takeover on first load (TV just switched on).
    if (before === null) return;

    const newcomers = inside.filter((no) => before.indexOf(no) < 0);
    if (newcomers.length === 0) return;

    setCalling(newcomers[newcomers.length - 1]);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCalling(''), seconds * 1000);
    // insideKey stands in for `inside`, which is a new array on every render.
  }, [insideKey, hasData, seconds]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return calling;
}

// ---------- Screen size ----------

/** Screens are laid out at the design's exact size, then scaled to the real TV. */
const DESIGN_SIZE = { wide: { w: 1920, h: 1080 }, tall: { w: 1080, h: 1920 } };

interface Viewport {
  layout: Layout;
  scale: number;
  /** Stage size in design px; at least the design size, extra space goes to flexible areas. */
  width: number;
  height: number;
}

function readViewport(): Viewport {
  const vw = window.innerWidth || DESIGN_SIZE.wide.w;
  const vh = window.innerHeight || DESIGN_SIZE.wide.h;
  const layout: Layout = vw >= vh ? 'wide' : 'tall';
  const design = DESIGN_SIZE[layout];
  const scale = Math.min(vw / design.w, vh / design.h);
  return { layout, scale, width: vw / scale, height: vh / scale };
}

function useViewport(): Viewport {
  const [viewport, setViewport] = useState<Viewport>(readViewport);
  useEffect(() => {
    const onResize = () => setViewport(readViewport());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return viewport;
}

/** Text is re-fitted once Manrope has loaded, because the fallback font measures differently. */
function useFontsReady(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const fonts = (document as Document & { fonts?: { ready: Promise<unknown> } }).fonts;
    if (!fonts) return;
    let cancelled = false;
    fonts.ready.then(() => { if (!cancelled) setReady(true); });
    return () => { cancelled = true; };
  }, []);
  return ready;
}

/** Link sizes are real screen px; convert them into the scaled design space. */
function toDesignPx(sizes: SizeInputs, scale: number): SizeInputs {
  const convert = (v?: number) => (v === undefined ? undefined : Math.round(v / scale));
  return {
    photoWidth: convert(sizes.photoWidth),
    photoHeight: convert(sizes.photoHeight),
    doctorFont: convert(sizes.doctorFont),
    roomFont: convert(sizes.roomFont),
  };
}

/** Nudges the whole screen a few pixels every ~7 minutes to avoid burn-in on always-on panels. */
const BURN_IN_STEPS = [[0, 0], [3, 2], [-2, 3], [2, -3], [-3, -2]];
const BURN_IN_INTERVAL_MS = 7 * 60 * 1000;

function useBurnInShift(): number[] {
  const [step, setStep] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setStep((s) => (s + 1) % BURN_IN_STEPS.length), BURN_IN_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);
  return BURN_IN_STEPS[step];
}

// ---------- App ----------

function App() {
  const inputs = useRef(readLinkInputs(window.location.search)).current;
  const feed = useDisplayFeed(inputs.hosp, inputs.roomno);
  const viewport = useViewport();
  const fontsReady = useFontsReady();
  const shift = useBurnInShift();
  const layout = viewport.layout;

  const envelope = feed.envelope;
  const display = envelope ? envelope.display : null;
  const callingSeconds = envelope ? envelope.nowCallingSeconds : DEFAULT_NOW_CALLING_SECONDS;
  const calling = useNowCalling(display, callingSeconds);
  const screen: ScreenName = calling ? 'calling' : pickScreen(display);

  const clock: ClockInfo = {
    serverSkewMs: envelope ? envelope.serverTimeMs - feed.receivedAtMs : 0,
    utcOffsetMinutes: envelope ? envelope.utcOffsetMinutes : IST_OFFSET_MINUTES,
  };
  const status: FeedStatus = { live: feed.live, updatedAtMs: envelope ? envelope.updatedAtMs : 0 };

  const stageStyle = {
    width: viewport.width,
    height: viewport.height,
    transform: 'translate(' + shift[0] + 'px,' + shift[1] + 'px) scale(' + viewport.scale + ')',
  };
  const fitKey = Math.round(viewport.width) + 'x' + Math.round(viewport.height) + (fontsReady ? ':fonts' : '');

  return (
    <div className="stage" style={stageStyle}>
      <FitContext.Provider value={fitKey}>
        <ScreenView
          screen={screen}
          layout={layout}
          display={display}
          room={display && display.room ? display.room : inputs.roomno}
          sizes={toDesignPx(inputs, viewport.scale)}
          clock={clock}
          status={status}
          calling={{ hospitalNo: calling, seconds: callingSeconds }}
        />
      </FitContext.Provider>
    </div>
  );
}

// ---------- Error boundary: never a blank screen ----------

interface BoundaryState { failed: boolean }

class ErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { failed: false };
  private retryTimer: number | undefined;

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  componentDidCatch() {
    // Try rendering again shortly; fresh data often clears the problem.
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => this.setState({ failed: false }), 30000);
  }

  componentWillUnmount() {
    window.clearTimeout(this.retryTimer);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="fallback">
        <div className="fallback__text">Welcome</div>
      </div>
    );
  }
}

// Only start when loaded in the TV page (not when tests import the helpers above).
const rootElement = typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootElement) {
  createRoot(rootElement).render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>,
  );
}
