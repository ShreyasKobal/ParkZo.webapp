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
  requestQuote,
  todayIst,
} from "../../../lib/booking/quoteClient";

// "Book this parking": asks the server for a price and availability.
// It does NOT book, hold a slot or take payment (those come later).
export default function BookingQuote({ locationId }) {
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

  const loginHref = `/login?next=${encodeURIComponent(
    `/parking/${locationId}`
  )}`;

  return (
    <section className="pd-card pd-book" aria-labelledby="pd-book-title">
      <h2 id="pd-book-title">Book this parking</h2>

      {authLoading || !form ? (
        <p className="pd-muted">Loading…</p>
      ) : !user ? (
        <div className="pd-book-login">
          <p className="pd-muted">Log in to check the price for your time.</p>
          <Link href={loginHref} className="btn btn-primary">
            Log in to book
          </Link>
        </div>
      ) : (
        <form className="pd-book-form" onSubmit={handleCheck} noValidate>
          <label className="pd-book-vehicle">
            Vehicle
            <select
              value={form.vehicle}
              onChange={(e) => update("vehicle", e.target.value)}
            >
              <option value="4_wheeler">4-wheeler</option>
              <option value="2_wheeler">2-wheeler</option>
            </select>
          </label>
          <div className="pd-book-fields">
            <label>
              Start date
              <input
                type="date"
                value={form.startDate}
                min={todayIst()}
                onChange={(e) => update("startDate", e.target.value)}
              />
            </label>
            <label>
              Start time
              <input
                type="time"
                value={form.startTime}
                onChange={(e) => update("startTime", e.target.value)}
              />
            </label>
            <label>
              End date
              <input
                type="date"
                value={form.endDate}
                min={form.startDate || todayIst()}
                onChange={(e) => update("endDate", e.target.value)}
              />
            </label>
            <label>
              End time
              <input
                type="time"
                value={form.endTime}
                onChange={(e) => update("endTime", e.target.value)}
              />
            </label>
          </div>
          <p className="pd-book-note">
            Times are India time (IST). Minimum 1 hour. Billed in 30-minute
            blocks.
          </p>

          <button
            type="submit"
            className="btn btn-primary"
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
