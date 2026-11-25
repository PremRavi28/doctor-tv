import { createContext, RefObject, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ClockInfo, DisplayData, Doctor, FeedStatus, Layout, Patient, ScheduleDay, ScreenName, SizeInputs } from './App';
import logoUrl from './logo.png';

/** Changes whenever text must be re-measured (screen resized, web font loaded). */
export const FitContext = createContext('');

interface ScreenProps {
  screen: ScreenName;
  layout: Layout;
  display: DisplayData | null;
  room: string;
  /** Fixed sizes from the link, already in design px. */
  sizes: SizeInputs;
  clock: ClockInfo;
  status: FeedStatus;
  /** Patient just called inside ('' = none) and how long the takeover lasts. */
  calling: { hospitalNo: string; seconds: number };
}

/** [max, min] font sizes in design px; text shrinks within this range to fit. */
const TEXT_SIZES = {
  wide: {
    room: [140, 64], name: [66, 36], qual: [28, 22], insideOne: [112, 56], insideTwo: [80, 44], next: [124, 60], waiting: [60, 34],
    scheduleName: [64, 42], scheduleQual: [26, 20], bandTime: [60, 36], cell: [34, 22],
  },
  tall: {
    room: [124, 60], name: [60, 34], qual: [28, 22], insideOne: [108, 56], insideTwo: [62, 40], next: [100, 56], waiting: [72, 40],
    scheduleName: [60, 34], scheduleQual: [28, 22], bandTime: [80, 44], cell: [32, 20],
  },
};

export function ScreenView(props: ScreenProps) {
  const { screen, layout, display } = props;
  const now = hospitalNow(useNow(30000), props.clock);
  const doctor = display ? display.doctor : null;
  // The schedule screen shows the full timetable, so the week chips are only needed with patients.
  const week = doctor && screen === 'patients' ? doctor.schedule : [];

  return (
    <div className={'screen screen--' + layout + ' screen--' + screen}>
      <TopBar layout={layout} room={props.room} roomFont={props.sizes.roomFont} clock={props.clock} status={props.status} showFeed={screen !== 'calling'} />
      <div className="screen__body">
        {screen === 'patients' && display && doctor && (
          <>
            <DoctorCard layout={layout} doctor={doctor} sizes={props.sizes} />
            <PatientQueue layout={layout} patients={display.patients} schedule={doctor.schedule} now={now} />
          </>
        )}
        {screen === 'schedule' && doctor && <ScheduleScreen layout={layout} doctor={doctor} sizes={props.sizes} now={now} />}
        {screen === 'doctors' && display && <DoctorsScreen layout={layout} doctors={display.doctors} />}
        {screen === 'calling' && display && (
          <CallingScreen layout={layout} display={display} room={props.room} hospitalNo={props.calling.hospitalNo} seconds={props.calling.seconds} />
        )}
        {screen === 'welcome' && <WelcomeScreen layout={layout} hospitalName={display ? display.hospitalName : ''} room={props.room} />}
      </div>
      {/* Welcome carries the logo in its own card; Now calling keeps the screen for the call. */}
      {screen !== 'welcome' && screen !== 'calling' && <BottomBar layout={layout} hospitalName={display ? display.hospitalName : ''} week={week} now={now} />}
    </div>
  );
}

// ---------- Hospital clock ----------

const DAY_CODES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * Hospital wall-clock time from the server clock (TV clocks are often wrong).
 * Read it with the getUTC* methods only.
 */
function hospitalNow(localMs: number, clock: ClockInfo): Date {
  return new Date(localMs + clock.serverSkewMs + clock.utcOffsetMinutes * 60000);
}

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

function minutesOfDay(d: Date): number {
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** 9:05 -> { time: "9:05", ampm: "AM" } */
function twelveHour(minutes: number): { time: string; ampm: string } {
  const h24 = Math.floor(minutes / 60) % 24;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return { time: h12 + ':' + pad2(minutes % 60), ampm: h24 < 12 ? 'AM' : 'PM' };
}

/** Short clock for sessions: 540 -> "9 AM", 570 -> "9:30 AM". */
function sessionClock(minutes: number): string {
  const t = twelveHour(minutes);
  return (minutes % 60 === 0 ? t.time.split(':')[0] : t.time) + ' ' + t.ampm;
}

/** Appointment time "13:15" -> "01:15 PM", as on the design boards. */
export function appointmentTime(value: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return value;
  const t = twelveHour(parseInt(match[1], 10) * 60 + parseInt(match[2], 10));
  return (t.time.length < 5 ? '0' : '') + t.time + ' ' + t.ampm;
}

// ---------- Weekly schedule ----------

interface Slot { start: number; end: number }

const SLOT_PATTERN = /^\s*(\d{1,2})[:.](\d{2})\s*[-–]\s*(\d{1,2})[:.](\d{2})\s*$/;

export function parseSlot(value: string): Slot | null {
  const m = SLOT_PATTERN.exec(value);
  if (!m) return null;
  const start = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  const end = parseInt(m[3], 10) * 60 + parseInt(m[4], 10);
  return end > start ? { start, end } : null;
}

function rangeText(slot: Slot): string {
  return sessionClock(slot.start) + ' – ' + sessionClock(slot.end);
}

function slotsOn(schedule: ScheduleDay[], dayIndex: number): Slot[] {
  const code = DAY_CODES[dayIndex];
  const slots: Slot[] = [];
  for (const day of schedule) {
    if (day.day !== code) continue;
    for (const raw of day.slots) {
      const slot = parseSlot(raw);
      if (slot) slots.push(slot);
    }
  }
  return slots.sort((a, b) => a.start - b.start);
}

function todaySessionText(schedule: ScheduleDay[], now: Date): string {
  return slotsOn(schedule, now.getUTCDay()).map(rangeText).join(' · ');
}

/** End of the session running now or still ahead today; empty once today's sessions are over. */
export function sessionEndText(schedule: ScheduleDay[], now: Date): string {
  const nowMin = minutesOfDay(now);
  const current = slotsOn(schedule, now.getUTCDay()).filter((s) => s.end > nowMin)[0];
  return current ? sessionClock(current.end) : '';
}

/** The next session that has not started yet: later today, else the next working day. */
function nextSession(schedule: ScheduleDay[], now: Date): { day: number; offset: number; slot: Slot; today: boolean } | null {
  const today = now.getUTCDay();
  const later = slotsOn(schedule, today).filter((s) => s.start > minutesOfDay(now))[0];
  if (later) return { day: today, offset: 0, slot: later, today: true };
  for (let offset = 1; offset <= 7; offset++) {
    const day = (today + offset) % 7;
    const first = slotsOn(schedule, day)[0];
    if (first) return { day, offset, slot: first, today: false };
  }
  return null;
}

function nextSessionShort(schedule: ScheduleDay[], now: Date): string {
  const next = nextSession(schedule, now);
  if (!next) return '';
  return (next.today ? 'Today' : titleCase(DAY_CODES[next.day])) + ' ' + rangeText(next.slot);
}

function titleCase(code: string): string {
  return code.charAt(0) + code.slice(1).toLowerCase();
}

/** Working days from today onwards, each as "MON 9 AM – 1 PM". */
export function weekChips(schedule: ScheduleDay[], now: Date): { label: string; today: boolean }[] {
  const today = now.getUTCDay();
  const chips: { label: string; today: boolean }[] = [];
  for (let offset = 0; offset < 7; offset++) {
    const day = (today + offset) % 7;
    const slots = slotsOn(schedule, day);
    if (slots.length) chips.push({ label: DAY_CODES[day] + ' ' + slots.map(rangeText).join(' · '), today: offset === 0 });
  }
  return chips;
}

// ---------- Text fitting ----------

interface FitTextProps {
  text: string;
  /** [max, min] font size in design px. */
  range: number[];
  lines: number;
  /** A size from the link: used as-is, no fitting. */
  fixed?: number;
  className?: string;
}

/** Shrinks text until it fits its box in `lines` lines; at the minimum it may wrap further but is never cut. */
function FitText(props: FitTextProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const fitKey = useContext(FitContext);
  const max = props.range[0];
  const min = props.range[1];

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (props.fixed) {
      el.style.fontSize = props.fixed + 'px';
      return;
    }
    let size = max;
    el.style.fontSize = size + 'px';
    while (size > min && overflows(el, props.lines)) {
      size = Math.max(min, size - 2);
      el.style.fontSize = size + 'px';
    }
  }, [props.text, props.lines, props.fixed, max, min, fitKey]);

  const lineClass = props.lines === 1 ? ' fit--one' : '';
  return <span ref={ref} className={'fit' + lineClass + ' ' + (props.className || '')}>{props.text}</span>;
}

/** Too wide, or wraps onto more lines than allowed. (Box height, not glyph overflow: tight line-heights are intended.) */
function overflows(el: HTMLElement, lines: number): boolean {
  if (el.scrollWidth > el.clientWidth + 1) return true;
  if (lines === 1) return false;
  const lineHeight = parseFloat(window.getComputedStyle(el).lineHeight);
  return lineHeight > 0 && el.offsetHeight > lineHeight * lines + 2;
}

/** How many rows of at least `rowMin` px fit in the box (so we show fewer rows instead of overflowing). */
function useRowsThatFit(ref: RefObject<HTMLElement>, rowMin: number, gap: number, wanted: number): number {
  const [count, setCount] = useState(wanted);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fits = Math.max(1, Math.floor((el.clientHeight + gap) / (rowMin + gap)));
    const next = Math.min(wanted, fits);
    if (next !== count) setCount(next);
  });
  return Math.min(count, wanted);
}

// ---------- Top and bottom bars ----------

function TopBar(props: { layout: Layout; room: string; roomFont?: number; clock: ClockInfo; status: FeedStatus; showFeed: boolean }) {
  const now = hospitalNow(useNow(1000), props.clock);
  const time = twelveHour(minutesOfDay(now));
  const dayName = props.layout === 'wide' ? DAY_NAMES[now.getUTCDay()] : DAY_NAMES[now.getUTCDay()].slice(0, 3);
  const date = dayName + ', ' + now.getUTCDate() + ' ' + MONTHS[now.getUTCMonth()];
  const updated = props.status.updatedAtMs
    ? twelveHour(minutesOfDay(new Date(props.status.updatedAtMs + props.clock.utcOffsetMinutes * 60000))).time
    : '';

  return (
    <header className="topbar">
      <div className="room">
        {props.room && <span className="room__label">ROOM</span>}
        {props.room && <FitText className="room__number" text={props.room} range={TEXT_SIZES[props.layout].room} lines={1} fixed={props.roomFont} />}
      </div>
      <div className="clock">
        <span className="clock__time">
          {time.time} <span className="clock__ampm">{time.ampm}</span>
        </span>
        <span className="clock__meta">
          {date}
          {props.showFeed && props.status.live && <span className="feed feed--live"><span className="feed__dot" />Live</span>}
          {props.showFeed && !props.status.live && <span className="feed feed--stale"><span className="feed__dot" />Updated {updated}</span>}
        </span>
      </div>
    </header>
  );
}

function BottomBar(props: { layout: Layout; hospitalName: string; week: ScheduleDay[]; now: Date }) {
  const chips = weekChips(props.week, props.now);
  const brand = (
    <div className="brand">
      <img className="brand__logo" src={logoUrl} alt="Manipal Hospitals" />
      {props.hospitalName && <span className="brand__name">{props.hospitalName}</span>}
    </div>
  );
  const week = chips.length > 0 && (
    <div className="week">
      {chips.map((chip) => (
        <span key={chip.label} className={'chip' + (chip.today ? ' chip--today' : '')}>{chip.label}</span>
      ))}
    </div>
  );
  // Sideways: brand left, week right. Upright: week above brand.
  return props.layout === 'wide' ? (
    <footer className="bottombar">{brand}{week}</footer>
  ) : (
    <footer className="bottombar">{week}{brand}</footer>
  );
}

// ---------- Doctor ----------

function initials(name: string): string {
  const words = name.replace(/^dr\.?\s+/i, '').split(/\s+/).filter(Boolean);
  return words.slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join('') || '?';
}

function DoctorPhoto(props: { doctor: Doctor; className: string; style?: { width?: number; height?: number } }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [props.doctor.photoUrl]);
  const showPhoto = props.doctor.photoUrl && !broken;
  return (
    <div className={props.className + (showPhoto ? '' : ' photo--initials')} style={props.style}>
      {showPhoto ? (
        <img className="photo__img" src={props.doctor.photoUrl} alt="" onError={() => setBroken(true)} />
      ) : (
        <span className="photo__initials">{initials(props.doctor.name)}</span>
      )}
    </div>
  );
}

function DoctorCard(props: { layout: Layout; doctor: Doctor; sizes: SizeInputs; variant?: 'schedule' }) {
  const { doctor, sizes, layout } = props;
  const sizesFor = TEXT_SIZES[layout];
  const onSchedule = props.variant === 'schedule';
  const text = { name: onSchedule ? sizesFor.scheduleName : sizesFor.name, qual: onSchedule ? sizesFor.scheduleQual : sizesFor.qual };
  // Sideways the photo spans the card width, so a fixed photo width sets the card width.
  const cardStyle = layout === 'wide' && sizes.photoWidth ? { width: sizes.photoWidth } : undefined;
  const photoStyle = layout === 'wide'
    ? (sizes.photoHeight ? { height: sizes.photoHeight } : undefined)
    : { width: sizes.photoWidth, height: sizes.photoHeight };
  const fixedPhotoHeight = layout === 'wide' && sizes.photoHeight ? ' photo--fixed' : '';

  return (
    <section className={'doctor-card' + (onSchedule ? ' doctor-card--schedule' : '') + (cardStyle ? ' doctor-card--fixed' : '')} style={cardStyle} aria-label="Doctor">
      <DoctorPhoto doctor={doctor} className={'photo' + fixedPhotoHeight} style={photoStyle} />
      <div className="doctor-card__text">
        <FitText className="doctor-card__name" text={doctor.name} range={text.name} lines={2} fixed={sizes.doctorFont} />
        {doctor.department && <span className="doctor-card__dept">{doctor.department}</span>}
        {doctor.qualification && <FitText className="doctor-card__qual" text={doctor.qualification} range={text.qual} lines={2} />}
      </div>
    </section>
  );
}

// ---------- Patients ----------

/** "MHW10001" -> prefix "MHW" (small) + number "10001" (big). */
export function splitHospitalNo(value: string): { prefix: string; number: string } {
  const match = /^([A-Za-z]+)(\d.*)$/.exec(value);
  return match ? { prefix: match[1].toUpperCase(), number: match[2] } : { prefix: '', number: value };
}

function HospitalNo(props: { value: string; range: number[] }) {
  const parts = splitHospitalNo(props.value);
  return (
    <span className="hospno">
      {parts.prefix && <span className="hospno__prefix">{parts.prefix}</span>}
      <FitText className="hospno__number" text={parts.number} range={props.range} lines={1} />
    </span>
  );
}

export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return n + 'th';
  return n + (n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th');
}

const WIDE_WAITING_COLUMNS = 4;
const TALL_WAITING_ROW_MIN = 96;
const TALL_WAITING_GAP = 12;

function PatientQueue(props: { layout: Layout; patients: Patient[]; schedule: ScheduleDay[]; now: Date }) {
  const { layout, patients } = props;
  const inside = patients.filter((p) => p.status === 'inside');
  const next = patients.filter((p) => p.status === 'next')[0];
  const waiting = patients.filter((p) => p.status === 'waiting');

  return (
    <div className="queue">
      <div className="queue__top">
        <InsideCard layout={layout} inside={inside} todaySession={todaySessionText(props.schedule, props.now)} />
        {next ? (
          <NextCard layout={layout} patient={next} first={inside.length === 0} />
        ) : (
          <NoNextCard sessionEnd={sessionEndText(props.schedule, props.now)} />
        )}
      </div>
      <WaitingList layout={layout} waiting={waiting} nextSession={nextSessionShort(props.schedule, props.now)} />
    </div>
  );
}

function InsideCard(props: { layout: Layout; inside: Patient[]; todaySession: string }) {
  const text = TEXT_SIZES[props.layout];
  const { inside } = props;
  return (
    <section className="qcard qcard--inside" aria-label="Inside now">
      <div className="qcard__head">
        <span className="qcard__label"><span className="dot" />INSIDE NOW</span>
      </div>
      {inside.length === 0 && (
        <div className="qcard__empty">
          <span className="qcard__empty-title">Starting soon</span>
          {props.todaySession && <span className="qcard__empty-sub">Today&rsquo;s session &middot; {props.todaySession}</span>}
        </div>
      )}
      {inside.length === 1 && (
        <div className="inside-one">
          <HospitalNo value={inside[0].hospitalNo} range={text.insideOne} />
          <span className="qcard__time">{appointmentTime(inside[0].time)}</span>
        </div>
      )}
      {inside.length > 1 && (
        <div className="inside-two">
          {inside.map((p) => (
            <div key={p.hospitalNo + p.time} className="inside-two__item">
              <HospitalNo value={p.hospitalNo} range={text.insideTwo} />
              <span className="qcard__time">{appointmentTime(p.time)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function NextCard(props: { layout: Layout; patient: Patient; first: boolean }) {
  const word = props.first ? 'FIRST' : 'NEXT';
  return (
    <section className="qcard qcard--next" aria-label="Next">
      <div className="qcard__head">
        {props.layout === 'wide' ? (
          <span className="qcard__label"><span className="dot" />{word} &middot; BE READY</span>
        ) : (
          <>
            <span className="qcard__label"><span className="dot" />{word}</span>
            <span className="qcard__sub">Please be ready</span>
          </>
        )}
      </div>
      <HospitalNo value={props.patient.hospitalNo} range={TEXT_SIZES[props.layout].next} />
      <span className="qcard__time">{appointmentTime(props.patient.time)}</span>
    </section>
  );
}

function NoNextCard(props: { sessionEnd: string }) {
  return (
    <section className="qcard qcard--no-next" aria-label="Next">
      <div className="qcard__head">
        <span className="qcard__label"><span className="dot" />NEXT</span>
      </div>
      <div className="qcard__empty">
        <span className="qcard__empty-title">No one next</span>
        {props.sessionEnd && <span className="qcard__empty-sub">Session ends at {props.sessionEnd}</span>}
      </div>
    </section>
  );
}

function WaitingList(props: { layout: Layout; waiting: Patient[]; nextSession: string }) {
  const listRef = useRef<HTMLDivElement>(null);
  const tallRows = useRowsThatFit(listRef, TALL_WAITING_ROW_MIN, TALL_WAITING_GAP, props.waiting.length);
  const wide = props.layout === 'wide';
  const shown = props.waiting.slice(0, wide ? WIDE_WAITING_COLUMNS : tallRows);
  // Sideways keeps 4 equal columns even with fewer patients, as on the design board.
  const fillers = wide && shown.length > 0 ? WIDE_WAITING_COLUMNS - shown.length : 0;
  const range = TEXT_SIZES[props.layout].waiting;

  return (
    <section className="waiting" aria-label="Waiting">
      <span className="waiting__label">WAITING</span>
      <div className="waiting__list" ref={listRef}>
        {shown.length === 0 && (
          <div className="waiting__none">
            <span className="waiting__none-title"><span className="dot" />No one waiting</span>
            {props.nextSession && <span className="waiting__none-sub">Next session &middot; {props.nextSession}</span>}
          </div>
        )}
        {shown.map((p, i) => (
          <div key={p.hospitalNo + p.time} className="wcard">
            <span className="wcard__place"><span className="pill">{ordinal(i + 2)} in line</span></span>
            <HospitalNo value={p.hospitalNo} range={range} />
            <span className="wcard__time">{appointmentTime(p.time)}</span>
          </div>
        ))}
        {Array.from({ length: fillers }).map((_, i) => <div key={'filler' + i} className="wcard wcard--filler" />)}
      </div>
    </section>
  );
}

// ---------- Doctor + weekly schedule (no patients) ----------

const NOON = 12 * 60;
/** Timetable rows run Monday to Sunday. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

interface Band { label: string; time: string; note: string }

/** The blue band: today's session if one is still running or ahead, otherwise the next OPD day. */
export function scheduleBand(schedule: ScheduleDay[], now: Date): Band {
  const today = now.getUTCDay();
  const todaySlots = slotsOn(schedule, today);
  const nowMin = minutesOfDay(now);

  if (todaySlots.some((s) => s.end > nowMin)) {
    return { label: 'TODAY · ' + DAY_NAMES[today].toUpperCase(), time: todaySlots.map(rangeText).join(' · '), note: 'No patients right now' };
  }

  const note = todaySlots.length ? 'Today’s OPD is over' : 'Not in today';
  const next = nextSession(schedule, now);
  if (!next) return { label: 'OPD TIMINGS', time: 'Please ask at the front desk', note };

  const date = new Date(now.getTime() + next.offset * 86400000);
  const when = DAY_CODES[next.day] + ', ' + date.getUTCDate() + ' ' + MONTHS[date.getUTCMonth()].toUpperCase();
  return { label: 'NEXT OPD · ' + when, time: slotsOn(schedule, next.day).map(rangeText).join(' · '), note };
}

function ScheduleScreen(props: { layout: Layout; doctor: Doctor; sizes: SizeInputs; now: Date }) {
  const { layout, doctor } = props;
  const band = <ScheduleBand layout={layout} band={scheduleBand(doctor.schedule, props.now)} />;
  const table = <ScheduleTable layout={layout} schedule={doctor.schedule} now={props.now} />;

  return layout === 'wide' ? (
    <>
      <DoctorCard layout={layout} doctor={doctor} sizes={props.sizes} variant="schedule" />
      <section className="timings" aria-label="OPD timings">{band}{table}</section>
    </>
  ) : (
    <>
      <DoctorCard layout={layout} doctor={doctor} sizes={props.sizes} variant="schedule" />
      {band}
      <section className="timings" aria-label="OPD timings">{table}</section>
    </>
  );
}

function ScheduleBand(props: { layout: Layout; band: Band }) {
  const { band } = props;
  const time = <FitText className="band__time" text={band.time} range={TEXT_SIZES[props.layout].bandTime} lines={1} />;
  const note = <span className="band__note"><span className="dot" />{band.note}</span>;
  const label = <span className="band__label">{band.label}</span>;

  return (
    <section className="band" aria-label="Today">
      <span className="band__glow" />
      {props.layout === 'wide' ? (
        <>
          <div className="band__text">{label}{time}</div>
          {note}
        </>
      ) : (
        <>
          <div className="band__top">{label}{note}</div>
          {time}
        </>
      )}
    </section>
  );
}

function ScheduleTable(props: { layout: Layout; schedule: ScheduleDay[]; now: Date }) {
  const today = props.now.getUTCDay();
  const range = TEXT_SIZES[props.layout].cell;

  return (
    <div className="table">
      <div className="table__head">
        <span className="col col--day">DAY</span>
        <span className="col">MORNING</span>
        <span className="col">EVENING</span>
      </div>
      {WEEK_ORDER.map((day) => {
        const slots = slotsOn(props.schedule, day);
        const morning = slots.filter((s) => s.start < NOON).map(rangeText).join(' · ');
        const evening = slots.filter((s) => s.start >= NOON).map(rangeText).join(' · ');
        const rowClass = 'trow' + (day === today ? ' trow--today' : '') + (slots.length ? '' : ' trow--off');
        return (
          <div key={day} className={rowClass}>
            <span className="col col--day">
              <span className="trow__day">{DAY_NAMES[day]}</span>
              {day === today && <span className="today-pill">TODAY</span>}
            </span>
            <span className="col"><ScheduleCell text={morning} range={range} /></span>
            <span className="col"><ScheduleCell text={evening} range={range} /></span>
          </div>
        );
      })}
    </div>
  );
}

function ScheduleCell(props: { text: string; range: number[] }) {
  return props.text
    ? <FitText className="trow__cell" text={props.text} range={props.range} lines={1} />
    : <span className="trow__cell trow__cell--empty">&mdash;</span>;
}

// ---------- Many doctors (no doctor session in this room today) ----------

const DOCTORS_PER_PAGE = 4;
const DOCTOR_PAGE_MS = 15000;

/** Name size by how many cards share the screen: [1-2, 3, 4]. */
const MULTI_NAME_MAX = { wide: [60, 52, 42], tall: [58, 52, 48] };
const MULTI_NAME_MIN = 32;

/**
 * More than 4 doctors rotate every 15 s. Pages are balanced (6 doctors = 3 + 3, not 4 + 2)
 * so the cards keep the same size on every page.
 */
function useDoctorPages(doctors: Doctor[]): { shown: Doctor[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(doctors.length / DOCTORS_PER_PAGE));
  const perPage = Math.ceil(doctors.length / pages);
  const [page, setPage] = useState(0);

  useEffect(() => {
    if (pages < 2) return;
    const timer = window.setInterval(() => setPage((p) => (p + 1) % pages), DOCTOR_PAGE_MS);
    return () => window.clearInterval(timer);
  }, [pages]);

  const current = page < pages ? page : 0;
  return { shown: doctors.slice(current * perPage, (current + 1) * perPage), page: current, pages };
}

/** Gives every card's text block the height of the tallest, so all photos line up. */
function useEqualHeights(ref: RefObject<HTMLElement>, selector: string, enabled: boolean, key: string) {
  const fitKey = useContext(FitContext);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const blocks = Array.prototype.slice.call(root.querySelectorAll(selector)) as HTMLElement[];
    blocks.forEach((b) => { b.style.minHeight = ''; });
    if (!enabled) return;
    const tallest = blocks.reduce((max, b) => Math.max(max, b.offsetHeight), 0);
    blocks.forEach((b) => { b.style.minHeight = tallest + 'px'; });
  }, [enabled, key, fitKey]);
}

function DoctorsScreen(props: { layout: Layout; doctors: Doctor[] }) {
  const { layout } = props;
  const { shown, page, pages } = useDoctorPages(props.doctors);
  const count = shown.length;
  const nameMax = MULTI_NAME_MAX[layout][count <= 2 ? 0 : count === 3 ? 1 : 2];
  const gridRef = useRef<HTMLDivElement>(null);
  // Sideways the photos sit above the text, so equal text blocks keep the photos lined up.
  useEqualHeights(gridRef, '.mdoc__text', layout === 'wide', page + shown.map((d) => d.code + d.name).join('|'));

  const pill = pages > 1 && <span className="pill">{page + 1} / {pages}</span>;
  const help = <span className="mdocs__help">For today&rsquo;s timings, please ask at the front desk</span>;

  return (
    <div className={'mdocs mdocs--' + (count <= 2 ? 'few' : 'many')}>
      {layout === 'wide' ? (
        <div className="mdocs__head">
          <span className="mdocs__title">DOCTORS IN THIS ROOM</span>
          <span className="mdocs__right">{help}{pill}</span>
        </div>
      ) : (
        <div className="mdocs__head">
          <span className="mdocs__row"><span className="mdocs__title">DOCTORS IN THIS ROOM</span>{pill}</span>
          {help}
        </div>
      )}
      <div className={'mdocs__grid mdocs__grid--' + count} ref={gridRef}>
        {shown.map((d) => (
          <section key={d.code || d.name} className="mdoc" aria-label="Doctor">
            <DoctorPhoto doctor={d} className="photo mdoc__photo" />
            <div className="mdoc__text">
              <FitText className="mdoc__name" text={d.name} range={[nameMax, MULTI_NAME_MIN]} lines={2} />
              {d.department && <span className="mdoc__dept">{d.department}</span>}
              {d.qualification && <FitText className="mdoc__qual" text={d.qualification} range={[26, 20]} lines={2} />}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

// ---------- Welcome (no doctor found for this room) ----------

const HOSPITAL_NAME_SIZES = { wide: [92, 56], tall: [84, 52] };

function WelcomeScreen(props: { layout: Layout; hospitalName: string; room: string }) {
  return (
    <div className="welcome">
      <section className="welcome__card" aria-label="Welcome">
        <span className="welcome__glow welcome__glow--teal" />
        <span className="welcome__glow welcome__glow--navy" />
        <span className="welcome__plus" />
        {/* Slow drift: the old page's bouncing marquee, calmer, and it guards against burn-in. */}
        <div className="welcome__message">
          <img className="welcome__logo" src={logoUrl} alt="Manipal Hospitals" />
          <span className="welcome__to">Welcome to</span>
          <FitText className="welcome__name" text={props.hospitalName || 'Manipal Hospitals'} range={HOSPITAL_NAME_SIZES[props.layout]} lines={2} />
          <span className="welcome__rule" />
        </div>
      </section>
      <section className="help" aria-label="Room status">
        <span className="help__glow" />
        <span className="help__tag"><span className="dot" />{props.room ? 'ROOM ' + props.room + ' · FREE NOW' : 'WELCOME'}</span>
        <span className="help__step"><span className="help__num">1</span>Check the room on your slip</span>
        <span className="help__step"><span className="help__num">2</span>For help, ask at the front desk</span>
      </section>
    </div>
  );
}

// ---------- Now calling (short takeover when a new patient goes inside) ----------

const CALLING_NUMBER_SIZES = { wide: [300, 120], tall: [260, 110] };

function CallingScreen(props: { layout: Layout; display: DisplayData; room: string; hospitalNo: string; seconds: number }) {
  const { layout, display } = props;
  const parts = splitHospitalNo(props.hospitalNo);
  const next = display.patients.filter((p) => p.status === 'next')[0];
  const doctor = display.doctor;
  const doctorLine = doctor ? doctor.name + (doctor.department ? ' · ' + doctor.department : '') : '';

  return (
    <div className="calling">
      <section className="calling__card" aria-label="Now calling">
        <div className="calling__body">
          <span className="calling__tag"><span className="dot" />NOW CALLING</span>
          <span className="calling__number">
            {parts.prefix && <span className="calling__prefix">{parts.prefix}</span>}
            <FitText className="calling__digits" text={parts.number} range={CALLING_NUMBER_SIZES[layout]} lines={1} />
          </span>
          <span className="calling__go">
            Please go in to{layout === 'tall' ? <br /> : ' '}
            <span className="calling__room">{props.room ? 'Room ' + props.room : 'the room'}</span>
          </span>
          {doctorLine && <span className="calling__doctor">{doctorLine}</span>}
        </div>
        {/* Drains over the takeover time, so people can see it is temporary. */}
        <div className="calling__timer">
          <div className="calling__timer-fill" style={{ animationDuration: props.seconds + 's' }} />
        </div>
      </section>
      {next && (
        <div className="calling__next">
          {layout === 'wide' ? (
            <span className="qcard__label"><span className="dot" />NEXT &middot; BE READY</span>
          ) : (
            <span className="calling__next-label">
              <span className="qcard__label"><span className="dot" />NEXT</span>
              <span className="qcard__sub">Please be ready</span>
            </span>
          )}
          <span className="hospno">
            <span className="hospno__prefix">{splitHospitalNo(next.hospitalNo).prefix}</span>
            <span className="calling__next-number">{splitHospitalNo(next.hospitalNo).number}</span>
          </span>
        </div>
      )}
    </div>
  );
}
