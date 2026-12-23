"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAuth } from "../../../lib/auth/useAuth";
import { supabaseClient } from "../../../lib/supabaseClient";
import {
  addMinutesIst,
  buildQuoteWindow,
  defaultStart,
  formatAmount,
  formatDuration,
  getAccessToken,
  loggedOutAction,
  requestQuote,
  todayIst,
} from "../../../lib/booking/quoteClient";

// "Book this parking": asks the server for a price and availability.
// It does NOT book, hold a slot or take payment (those come later).
export default function BookingQuote({
  locationId,
  availability,
  returnTo,
  heading = "Book this parking",
}) {
  const { user, loading: authLoading } = useAuth();
  const [form, setForm] = useState(null); // set after mount (time-dependent)
  const [status, setStatus] = useState("idle"); // idle | loading | done | error
  const [quote, setQuote] = useState(null);
  const [errorText, setErrorText] = useState("");
  const abortRef = useRef(null);

  useEffect(() => {
    // Defaults: 4-wheeler, next half hour, 2 hours long. All fields editable.
    const start = defaultStart();
    const end = addMinutesIst(start.date, start.time, 120);
    setForm({
      vehicle: "4_wheeler",
      startDate: start.date,
      startTime: start.time,
      endDate: end.date,
      endTime: end.time,
    });
    return () => abortRef.current?.abort();
  }, []);

  function update(field, value) {
    abortRef.current?.abort(); // an older answer must never show for new inputs
    setForm((f) => ({ ...f, [field]: value }));
    setQuote(null);
    setErrorText("");
    setStatus("idle");
  }

  async function handleCheck(e) {
    e.preventDefault();
    const times = buildQuoteWindow(
      form.startDate,
      form.startTime,
      form.endDate,
      form.endTime
    );
    if (!times.ok) {
      setErrorText(times.message);
      setStatus("error");
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setStatus("loading");
    setQuote(null);
    setErrorText("");

    // getAccessToken never throws, so the card can't stay stuck on "Checking…".
    const session = await getAccessToken(supabaseClient.auth);
    if (controller.signal.aborted) return; // inputs changed while waiting
    if (!session.ok) {
      setErrorText(session.message);
      setStatus("error");
      return;
    }

    const result = await requestQuote({
      token: session.token,
      signal: controller.signal,
      body: {
        location_id: locationId,
        vehicle_type: form.vehicle,
        ...times.value,
      },
    });
    if (controller.signal.aborted) return;

    if (result.ok) {
      setQuote(result.quote);
      setStatus("done");
    } else {
      setErrorText(result.message);
      setStatus("error");
    }
  }

  // After login, come back to exactly where the visitor was.
  const loginHref = `/login?next=${encodeURIComponent(
    returnTo || `/parking/${locationId}`
  )}`;

  const action = loggedOutAction(availability.state, availability.available);

  return (
    <section className="pd-book" aria-labelledby="pd-book-title">
      <h2 id="pd-book-title">{heading}</h2>

      <AvailabilityBox availability={availability} />

      {authLoading || !form ? (
        <p className="pd-muted">Loading…</p>
      ) : !user ? (
        <div className={`pd-book-login ${action.kind}`}>
          <p className="pd-book-login-note">{action.note}</p>
          {action.label ? (
            <Link href={loginHref} className="pd-btn">
              {action.label}
            </Link>
          ) : (
            <Link href={loginHref} className="pd-book-later">
              Planning ahead? Log in to check another time.
            </Link>
          )}
        </div>
      ) : (
        <form className="pd-book-form" onSubmit={handleCheck} noValidate>
          {availability.state === "full" && (
            <p className="pd-book-banner">
              Full right now. You can still check a later time.
            </p>
          )}
          <div
            className="pd-seg"
            role="radiogroup"
            aria-label="Vehicle"
          >
            {[
              ["4_wheeler", "4-wheeler", "fa-car"],
              ["2_wheeler", "2-wheeler", "fa-motorcycle"],
            ].map(([value, label, icon]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={form.vehicle === value}
                className={form.vehicle === value ? "on" : ""}
                onClick={() => update("vehicle", value)}
              >
                <i className={`fa-solid ${icon}`} aria-hidden="true"></i>{" "}
                {label}
              </button>
            ))}
          </div>

          <fieldset className="pd-when">
            <legend>From</legend>
            <input
              type="date"
              aria-label="Start date"
              value={form.startDate}
              min={todayIst()}
              onChange={(e) => update("startDate", e.target.value)}
            />
            <input
              type="time"
              aria-label="Start time"
              value={form.startTime}
              onChange={(e) => update("startTime", e.target.value)}
            />
          </fieldset>
          <fieldset className="pd-when">
            <legend>Until</legend>
            <input
              type="date"
              aria-label="End date"
              value={form.endDate}
              min={form.startDate || todayIst()}
              onChange={(e) => update("endDate", e.target.value)}
            />
            <input
              type="time"
              aria-label="End time"
              value={form.endTime}
              onChange={(e) => update("endTime", e.target.value)}
            />
          </fieldset>
          <p className="pd-book-note">
            India time (IST). Minimum 1 hour.
          </p>

          <button
            type="submit"
            className="pd-btn"
            disabled={status === "loading"}
          >
            {status === "loading" ? "Checking…" : "Check price"}
          </button>

          <div aria-live="polite">
            {status === "error" && (
              <p className="pd-book-error" role="alert">
                {errorText}
              </p>
            )}
            {status === "done" && quote && (
              <QuoteResult quote={quote} />
            )}
          </div>
        </form>
      )}
    </section>
  );
}

function AvailabilityBox({ availability }) {
  if (availability.state === "unset") {
    return <p className="pd-avail pd-unset">{availability.label}</p>;
  }
  return (
    <div className={`pd-avail ${availability.state}`}>
      <div className="pd-avail-row">
        <span className="status">{availability.label}</span>
        <span className="pd-avail-slots">{availability.text}</span>
      </div>
      <div className="pd-avail-bar">
        <div style={{ width: `${availability.percentUsed}%` }}></div>
      </div>
      <p className="pd-avail-note">Right now through the next hour.</p>
    </div>
  );
}

function QuoteResult({ quote }) {
  if (!quote.available) {
    return (
      <p className="pd-book-full">
        No spots are free for that time. Try a different start or end time.
      </p>
    );
  }
  const billedMinutes = Number(quote.billable_blocks) * 30;
  const billedNote =
    Number.isFinite(billedMinutes) &&
    Math.round(Number(quote.duration_minutes)) !== billedMinutes
      ? ` (billed as ${formatDuration(billedMinutes)})`
      : "";
  return (
    <div className="pd-book-quote">
      <p className="pd-book-amount">{formatAmount(quote.amount)}</p>
      <p className="pd-muted">
        {formatDuration(quote.duration_minutes)}
        {billedNote} at {formatAmount(quote.rate_per_hour)}/hr ·{" "}
        {quote.available_slots}{" "}
        {quote.available_slots === 1 ? "spot" : "spots"} free
      </p>
      <p className="pd-book-note">
        This is a price check only. Nothing is booked or charged yet.
      </p>
    </div>
  );
}
