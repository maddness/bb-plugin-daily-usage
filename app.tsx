import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { DAY, DAYS, HOUR, MOSCOW_OFFSET, moscowMidnight, type DayUsage, type HourUsage, type UsageReport } from "./usage";
import "./timeline.css";

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const TITLE = `Активность за ${DAYS} дней`;
const ZONE = "Europe/Moscow";
const date = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: ZONE });
const fullDate = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", timeZone: ZONE });
const week = new Intl.DateTimeFormat("ru-RU", { weekday: "long", timeZone: ZONE });
const weekdays = ["Вс", "Пон", "ВТ", "Ср", "Чт", "Пт", "Сб"];
const time = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: ZONE });
const range = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric", timeZone: ZONE });
const integer = new Intl.NumberFormat("ru-RU");
const decimal = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
const hourLabel = (index: number) => String(index).padStart(2, "0");

function duration(ms: number) {
  if (ms > 0 && ms < 60_000) return "< 1 мин";
  const minutes = Math.floor(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return m + " мин";
  return m ? h + " ч " + m + " мин" : h + " ч";
}

function DayLabel({ day }: { day: DayUsage }) {
  const { start, agentMs, weeklyUsagePercent } = day;
  const weekday = new Date(start + MOSCOW_OFFSET).getUTCDay();
  const weekend = weekday === 0 || weekday === 6;
  const quota = weeklyUsagePercent === null ? "—" : weeklyUsagePercent > 0 && weeklyUsagePercent < 0.1
    ? "<0,1%" : "≈" + decimal.format(weeklyUsagePercent) + "%";
  return <div className={weekend ? "du-day du-weekend" : "du-day"} role="rowheader">
    <div className="du-day-date">
      <strong>{date.format(start)}</strong>
      <small title={week.format(start)}>{weekdays[weekday]}</small>
    </div>
    <small className="du-day-totals">
      <span title="Сумма времени работы всех агентов за день">{duration(agentMs)}</span>
      <span title={weeklyUsagePercent === null
        ? "Нет данных о недельной квоте Codex за этот день"
        : "Оценка расхода недельной квоты Codex за день"}>{quota}</span>
    </small>
  </div>;
}

function useReport() {
  const rpc = useRpc<typeof rpcContract>();
  const [report, setReport] = useState<UsageReport | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      if (inFlight || disposed || document.hidden) return;
      clearTimeout(timer);
      inFlight = true;
      try {
        const next = await rpc.call("report");
        if (!disposed) { setReport(next); setFailed(false); }
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        inFlight = false;
        if (!disposed) {
          const now = Date.now();
          timer = setTimeout(refresh, Math.min(30_000, moscowMidnight(now) + DAY - now + 50));
        }
      }
    }
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [rpc, attempt]);
  return { report, failed, retry: () => setAttempt(n => n + 1) };
}

function Summary({ days }: { days: DayUsage[] }) {
  const hours = days.flatMap(day => day.hours);
  const busy = hours.reduce((n, hour) => n + hour.activeMs, 0);
  const messages = hours.reduce((n, hour) => n + hour.messages, 0);
  const peak = Math.max(...hours.map(hour => hour.peak));
  return <dl className="du-summary">
    <div title="Время, когда работал хотя бы один агент"><dt>Время работы агентов</dt><dd>{duration(busy)}</dd></div>
    <div><dt>Ваши сообщения</dt><dd>{integer.format(messages)}</dd></div>
    <div><dt>Пик одновременно</dt><dd>{integer.format(peak)} <small>агент{agentEnding(peak)}</small></dd></div>
  </dl>;
}

function agentEnding(n: number) {
  if (n % 100 >= 11 && n % 100 <= 14) return "ов";
  if (n % 10 === 1) return "";
  return n % 10 >= 2 && n % 10 <= 4 ? "а" : "ов";
}

function MessageMarks({ count }: { count: number }) {
  if (!count) return null;
  return <span className="du-marks" aria-hidden="true">
    {Array.from({ length: count <= 3 ? count : 1 }, (_, i) => <i key={i} />)}
    {count > 3 && <b>{integer.format(count)}</b>}
  </span>;
}

function Bands({ day }: { day: DayUsage }) {
  // Coalesce per level: a second agent entering does not split the first lane.
  const bands = [];
  for (let lane = 0; lane < 4; lane++) {
    const runs: { from: number; to: number; extra: number }[] = [];
    for (const span of day.spans) {
      if (span.count <= lane) continue;
      const extra = lane === 3 ? span.count - 4 : 0;
      const prev = runs.at(-1);
      if (prev && prev.to === span.from && prev.extra === extra) prev.to = span.to;
      else runs.push({ from: span.from, to: span.to, extra });
    }
    for (const { from, to, extra } of runs) {
      // Each extra worker overlays another half-opacity blue layer.
      const strength = 100 * (1 - 0.5 ** extra);
      bands.push(<i key={lane + "/" + from} className="du-band" data-lane={lane + 1} style={{
        left: (100 * from / DAY) + "%", width: (100 * (to - from) / DAY) + "%",
        top: `calc(var(--du-band-top) + ${lane} * var(--du-band-step))`,
        backgroundColor: extra ? `color-mix(in srgb, var(--du-blue-max) ${strength}%, var(--du-blue))` : undefined,
      }} />);
    }
  }
  return <div className="du-bands" aria-hidden="true">{bands}</div>;
}

interface Selection { button: HTMLElement; start: number; hour: number; x: number; top: number; bottom: number; pinned: boolean }

function describe(start: number, hour: number, usage: HourUsage) {
  return `${fullDate.format(start)}, ${hourLabel(hour)}:00–${hourLabel(hour + 1)}:00 МСК. Время работы ${duration(usage.activeMs)}. Пик ${usage.peak}. Ваши сообщения ${usage.messages}.`;
}

function HourDetails({ chosen, usage, asOf }: { chosen: Selection; usage: HourUsage; asOf: number }) {
  const above = chosen.top > 144;
  const future = chosen.start + chosen.hour * HOUR > asOf;
  const left = Math.max(108, Math.min(window.innerWidth - 108, chosen.x));
  return <div className="du-tip" id="du-hour-detail" role="tooltip" style={{
    left, top: above ? chosen.top - 6 : chosen.bottom + 6, transform: above ? "translate(-50%, -100%)" : "translateX(-50%)",
  }}>
    <div className="du-tip-date">{fullDate.format(chosen.start)} · МСК</div>
    <strong>{hourLabel(chosen.hour)}:00 – {hourLabel(chosen.hour + 1)}:00</strong>
    {future ? <div className="du-future-note">Этот час ещё впереди</div> : <dl>
      <div><dt>Время работы</dt><dd>{duration(usage.activeMs)}</dd></div>
      <div><dt>Пик одновременно</dt><dd>{usage.peak}</dd></div>
      <div><dt>Ваши сообщения</dt><dd>{usage.messages}</dd></div>
    </dl>}
  </div>;
}

function Calendar({ report }: { report: UsageReport }) {
  const [chosen, setChosen] = useState<Selection | null>(null);
  const [tabCell, setTabCell] = useState({ day: 0, hour: Math.floor((report.asOf - report.days[0].start) / HOUR) });
  const calendar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const dismiss = () => setChosen(null);
    // Focusing an offscreen hour scrolls it into view before the scroll event arrives.
    const onScroll = () => setChosen(prev => {
      if (!prev) return null;
      const rect = prev.button.getBoundingClientRect();
      return rect.top === prev.top && (rect.left + rect.right) / 2 === prev.x ? prev : null;
    });
    const outside = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !calendar.current?.contains(e.target) || !e.target.closest(".du-hour")) dismiss();
    };
    const escape = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") dismiss(); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismiss);
    };
  }, []);

  function select(button: HTMLElement, start: number, hour: number, pin: boolean) {
    const rect = button.getBoundingClientRect();
    const next = { button, start, hour, x: (rect.left + rect.right) / 2, top: rect.top, bottom: rect.bottom, pinned: pin };
    setChosen(prev => {
      if (!pin && prev?.pinned) return prev;
      if (pin && prev?.pinned && prev.start === start && prev.hour === hour) return null;
      return next;
    });
  }
  function navigate(e: KeyboardEvent, day: number, hour: number) {
    switch (e.key) {
      case "ArrowLeft": hour--; break;
      case "ArrowRight": hour++; break;
      case "ArrowUp": day--; break;
      case "ArrowDown": day++; break;
      case "PageUp": day -= 7; break;
      case "PageDown": day += 7; break;
      case "Home": hour = 0; break;
      case "End": hour = 23; break;
      default: return;
    }
    e.preventDefault();
    day = Math.max(0, Math.min(report.days.length - 1, day));
    hour = Math.max(0, Math.min(23, hour));
    setChosen(null);
    calendar.current?.querySelector<HTMLButtonElement>(`[data-cell="${day}-${hour}"]`)?.focus();
  }

  const selectedDay = chosen && report.days.find(day => day.start === chosen.start);
  const percentNow = Math.max(0, Math.min(100, 100 * (report.asOf - report.days[0].start) / DAY));
  const leave = () => setChosen(prev => prev?.pinned ? prev : null);
  return <section className="du-calendar" aria-label="Почасовая активность" ref={calendar}>
    <div className="du-chart-head">
      <h2>По часам</h2>
      <div className="du-legend">
        <span><i className="du-key-work" />Работа агентов</span>
        <span><i className="du-dot" />Ваши сообщения</span>
        <span>% недельной квоты</span>
      </div>
    </div>
    <div className="du-scroll">
      <div className="du-chart" role="grid" aria-label={`${TITLE}, московское время`}>
        <div className="du-row du-axis" role="row">
          <div className="du-day" role="columnheader">День</div>
          <div className="du-scale" role="presentation">
            {HOURS.map(hour => <span key={hour} role="columnheader" className={hour % 3 === 0 ? "du-major" : ""}
              style={{ left: (hour / 24 * 100) + "%" }}>{hourLabel(hour)}</span>)}
            <span className="du-end" aria-hidden="true">24</span>
          </div>
        </div>
        {report.days.map((day, i) => <div key={day.start} className={"du-row du-data" + (i === 0 ? " du-today" : "")} role="row">
          <DayLabel day={day} />
          <div className="du-track" role="presentation">
            {i === 0 && <div className="du-now" aria-hidden="true" style={{ left: percentNow + "%" }} />}
            <Bands day={day} />
            {day.hours.map((usage, hour) => {
              const selected = chosen?.start === day.start && chosen?.hour === hour;
              return <div key={hour} role="gridcell" className="du-cell" aria-selected={!!selected}>
                <button type="button" className="du-hour" data-cell={i + "-" + hour}
                  tabIndex={i === tabCell.day && hour === tabCell.hour ? 0 : -1}
                  aria-label={describe(day.start, hour, usage)}
                  aria-describedby={selected ? "du-hour-detail" : undefined}
                  onKeyDown={e => navigate(e, i, hour)}
                  onPointerEnter={e => { if (e.pointerType === "mouse") select(e.currentTarget, day.start, hour, false); }}
                  onPointerLeave={leave}
                  onFocus={e => { setTabCell({ day: i, hour }); select(e.currentTarget, day.start, hour, false); }}
                  onBlur={leave}
                  onClick={e => select(e.currentTarget, day.start, hour, true)}>
                  <MessageMarks count={usage.messages} />
                </button>
              </div>;
            })}
          </div>
        </div>)}
      </div>
    </div>
    <div className="du-chart-foot">
      <span className="du-layer-key" aria-hidden="true"><i /><i /><i /><i /></span>
      <span>Одна полоса на агента. С пятого агента нижняя полоса темнеет.</span>
    </div>
    {chosen && selectedDay && <HourDetails chosen={chosen} usage={selectedDay.hours[chosen.hour]} asOf={report.asOf} />}
  </section>;
}

function DailyUsage() {
  const { report, failed, retry } = useReport();
  return <main className="du-page" lang="ru" data-bb-plugin="daily-usage" data-bb-plugin-root="">
    <div className="du-content">
      <header className="du-heading">
        <div><h1>{TITLE}</h1>
          {report && <p>{range.formatRange(report.days[report.days.length - 1].start, report.days[0].start)}</p>}
        </div>
        <div className="du-zone" title="Московское время, UTC+3">МСК <span>UTC+3</span></div>
      </header>
      {failed && <div className="du-notice" role="alert">Не удалось обновить историю. <button onClick={retry}>Повторить</button></div>}
      {!report && !failed && <p className="du-loading" role="status">Загружаю историю BB…</p>}
      {report && <>
        {report.missingThreads > 0 && <div className="du-notice" role="status">
          Неполные данные. Тредов с недоступной историей — {report.missingThreads}. <button onClick={retry}>Повторить</button>
        </div>}
        <Summary days={report.days} />
        <Calendar report={report} />
        <div className="du-updated">Обновлено в {time.format(report.asOf)} МСК</div>
      </>}
    </div>
  </main>;
}

export default definePluginApp(app => {
  app.slots.navPanel({ id: "timeline", path: "timeline", title: "Daily Usage", icon: "ChartColumn", component: DailyUsage });
});
