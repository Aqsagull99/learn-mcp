import { useEffect, useRef, useState } from "react";
import type { ReportSummary, StartOutput, StatusOutput } from "../../src/report-status-shapes";
import { formatCount, formatMoney } from "../shared/format";
import { errorText, useToolResult } from "../shared/useToolResult";
import "./task-status.css";

/*
 * TaskStatus (step 14): one sales report, first as progress, then as the
 * finished report. It is shown with get_report_status, start_sales_report and
 * generate_sales_report, so it gets one of two shapes:
 *   - a report's status (get_report_status, and a report task's result);
 *   - a report that was just started (start_sales_report, or
 *     generate_sales_report in a client without Tasks), or one that needs the
 *     user to confirm its size first.
 *
 * While the report is being built, the widget asks the server for its status
 * every few seconds with get_report_status, through the host
 * (app.callServerTool). The host sends that call with the user's own token, so
 * the server resolves the company again: the widget can only ever see a
 * report the user may see. It never polls faster than the server's own task
 * poll interval, stops as soon as the report is ready or has stopped, pauses
 * while the chat isn't visible, and gives up after half an hour (a button
 * checks again).
 */

/** The same 5 seconds the server gives Tasks clients as pollIntervalMs (src/report-tasks.ts). */
const POLL_MS = 5_000;
/** Polling stops after this long; a report normally takes well under a minute. */
const POLL_FOR_MS = 30 * 60 * 1000;

type Shown = { kind: "status"; status: StatusOutput } | { kind: "started"; start: StartOutput };

function shownOf(data: StatusOutput | StartOutput): Shown {
  return "months_read" in data ? { kind: "status", status: data } : { kind: "started", start: data };
}

/** Still being built: the widget keeps asking. Everything else is a state that won't change by waiting. */
const inProgress = (s: StatusOutput) => s.status === "running" || s.status === "awaiting_input";

const LABELS: Record<StatusOutput["status"], string> = {
  running: "Building",
  awaiting_input: "Needs your OK",
  awaiting_approval: "Ready · awaiting approval",
  published: "Published",
  rejected: "Rejected",
  refused: "Stopped",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** "2026-03" as "Mar 2026". */
function monthName(month: string): string {
  const date = new Date(`${month}-01T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? month : date.toLocaleDateString(undefined, { month: "short", year: "numeric", timeZone: "UTC" });
}

export function TaskStatus() {
  const { app, state, connectionError } = useToolResult<StatusOutput | StartOutput>("TaskStatus");
  const [shown, setShown] = useState<Shown | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  // Bumped to try again later without a new answer (while the chat is hidden).
  const [tick, setTick] = useState(0);
  const startedAt = useRef(Date.now());

  // A new result from the model replaces whatever was shown.
  useEffect(() => {
    if (state.status !== "ready") return;
    setShown(shownOf(state.data));
    setCheckError(null);
    setGaveUp(false);
    startedAt.current = Date.now();
  }, [state]);

  const reportId = shown?.kind === "status" ? shown.status.report_id : shown?.start.status === "running" ? shown.start.report_id : null;
  const keepAsking = !gaveUp && reportId !== null && (shown?.kind === "started" || (shown?.kind === "status" && inProgress(shown.status)));

  async function check() {
    if (!app || !reportId) return;
    try {
      const result = await app.callServerTool({ name: "get_report_status", arguments: { report_id: reportId } });
      if (result.isError || !result.structuredContent) {
        setCheckError(errorText(result));
        return;
      }
      setCheckError(null);
      setShown({ kind: "status", status: result.structuredContent as StatusOutput });
    } catch (error) {
      setCheckError(`Couldn't check the report: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // One check every POLL_MS while the report is in progress. Each new answer
  // schedules the next check, so a slow answer never stacks calls up.
  // check() isn't a dependency on purpose: it reads the latest app and report id each time.
  useEffect(() => {
    if (!keepAsking || !app) return;
    const timer = setTimeout(() => {
      if (Date.now() - startedAt.current > POLL_FOR_MS) {
        setGaveUp(true);
        return;
      }
      // While the chat is in a background tab nobody is watching: try again later.
      if (document.hidden) {
        setTick((t) => t + 1);
        return;
      }
      void check();
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [keepAsking, app, shown, tick]);

  if (connectionError) return <p className="widget error">Couldn't connect to the chat: {connectionError.message}</p>;
  if (state.status === "waiting" || !shown) return <p className="widget muted">Loading the report…</p>;
  if (state.status === "error") return <p className="widget error">{state.message}</p>;

  const again = () => {
    setGaveUp(false);
    startedAt.current = Date.now();
    void check();
  };

  return (
    <section className="widget task" aria-live="polite">
      {shown.kind === "started" ? <Started start={shown.start} /> : <Status status={shown.status} />}
      {checkError && <p className="error">{checkError}</p>}
      {gaveUp && (
        <p className="muted small">
          Stopped checking after 30 minutes.{" "}
          <button type="button" onClick={again} disabled={!app}>
            Check again
          </button>
        </p>
      )}
    </section>
  );
}

/** A report that was just started, or one waiting for the user to confirm its size before anything starts. */
function Started({ start }: { start: StartOutput }) {
  if (start.status === "needs_confirmation") {
    return (
      <>
        <Header title={`Sales report · ${start.period}`} badge="Needs your OK" tone="warn" />
        <p>
          This report would cover <strong>{start.months} months</strong> of orders, more than a year, so nothing has started yet.
        </p>
        <p className="muted small">Say yes in the chat to start it.</p>
      </>
    );
  }
  return (
    <>
      <Header title={`Sales report · ${start.period}`} badge="Building" tone="info" />
      <Progress read={0} total={start.months} step={null} />
    </>
  );
}

function Status({ status: s }: { status: StatusOutput }) {
  const tone = s.status === "awaiting_approval" || s.status === "published" ? "ok" : inProgress(s) ? (s.status === "awaiting_input" ? "warn" : "info") : "bad";
  return (
    <>
      <Header title={`Sales report · ${s.period}`} badge={LABELS[s.status]} tone={tone} />
      {s.status === "running" && <Progress read={s.months_read} total={s.months_total} step={s.current_step} />}
      {s.status === "awaiting_input" && (
        <>
          <Progress read={0} total={s.months_total} step={null} />
          <p>
            It covers <strong>{s.months_total} months</strong> of orders, so it waits for the person who started it to confirm the size. Nothing is read
            until then.
          </p>
        </>
      )}
      {s.error && <p className="error">{s.error}</p>}
      {s.summary && <Report summary={s.summary} />}
      <p className="muted small">{s.next_step}</p>
    </>
  );
}

function Header({ title, badge, tone }: { title: string; badge: string; tone: "info" | "warn" | "ok" | "bad" }) {
  return (
    <header className="task-header">
      <strong>{title}</strong>
      <span className={`badge ${tone}`}>{badge}</span>
    </header>
  );
}

/** Months read out of the report's own length, so the bar moves one month at a time. */
function Progress({ read, total, step }: { read: number; total: number; step: string | null }) {
  const percent = total > 0 ? Math.round((read / total) * 100) : 0;
  return (
    <div className="progress">
      <div className="progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={read} aria-label="Months read">
        <span className="progress-fill" style={{ width: `${percent}%` }} />
      </div>
      <div className="muted small">
        {read} of {total} months read{step ? ` · now on ${step}` : ""}
      </div>
    </div>
  );
}

/** The finished report: totals, revenue by month, and the top products and customers. */
function Report({ summary: r }: { summary: ReportSummary }) {
  const max = Math.max(...r.months.map((m) => m.revenue), 0);
  const height = (revenue: number) => (max > 0 ? Math.max((revenue / max) * 100, revenue > 0 ? 2 : 0) : 0);
  return (
    <div className="report">
      <dl className="totals">
        <div>
          <dt className="muted small">Revenue</dt>
          <dd>{formatMoney(r.revenue)}</dd>
        </div>
        <div>
          <dt className="muted small">Orders</dt>
          <dd>{formatCount(r.orders)}</dd>
        </div>
        <div>
          <dt className="muted small">Units</dt>
          <dd>{formatCount(r.units)}</dd>
        </div>
      </dl>

      <ol className="columns" aria-label="Revenue by month">
        {r.months.map((m) => (
          <li key={m.month} title={`${monthName(m.month)}: ${formatMoney(m.revenue)}, ${formatCount(m.orders)} orders`}>
            <span className="column-track">
              <span className="column-fill" style={{ height: `${height(m.revenue)}%` }} />
            </span>
            <span className="column-label small">{monthName(m.month).split(" ")[0]}</span>
          </li>
        ))}
      </ol>

      <div className="tops">
        <Top title="Top products" rows={r.topProducts.map((p) => ({ key: p.productId, name: p.name, revenue: p.revenue, detail: `${formatCount(p.units)} units` }))} />
        <Top
          title="Top customers"
          rows={r.topCustomers.map((c) => ({ key: c.customerId, name: c.name, revenue: c.revenue, detail: `${formatCount(c.orders)} orders` }))}
        />
      </div>
    </div>
  );
}

function Top({ title, rows }: { title: string; rows: { key: number; name: string; revenue: number; detail: string }[] }) {
  return (
    <div>
      <strong className="small">{title}</strong>
      {rows.length === 0 ? (
        <p className="muted small">No sales in this period.</p>
      ) : (
        <ol className="top-list">
          {rows.map((row) => (
            <li key={row.key}>
              <span>{row.name}</span>
              <span className="number">{formatMoney(row.revenue)}</span>
              <span className="muted small">{row.detail}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
