"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import Navbar from "../../components/Navbar";
import { usePublicParking } from "../../lib/parking/usePublicParking";
import { useAuth } from "../../lib/auth/useAuth";
import {
  STATE_LABEL,
  formatAddress,
  getAvailabilityState,
  percentUsed,
  slotsText,
} from "../../lib/parking/publicParking";
import { formatAmount, listCta } from "../../lib/booking/quoteClient";
import BookingQuote from "./[id]/BookingQuote";
import "../../css/parking.css";
import "../../css/parking-details.css";
import "../../css/parking-list.css";

const RESULT_LIMIT = 100; // the database function clamps to 100
const SEARCH_DEBOUNCE_MS = 300;

function availabilityOf(location) {
  const state = getAvailabilityState(
    location.availableSlots,
    location.totalSlots
  );
  return {
    state,
    label: STATE_LABEL[state],
    text: slotsText(location.availableSlots, location.totalSlots),
    available: location.availableSlots,
    percentUsed: percentUsed(location.availableSlots, location.totalSlots),
  };
}

function ParkingCard({ location, onBook }) {
  const availability = availabilityOf(location);
  const { state } = availability;
  const cta = listCta(state);

  return (
    <li className={`pl-card ${state}`}>
      <div className="pl-top">
        <div className="pl-info">
          <h2 className="pl-name">
            <Link href={`/parking/${location.id}`}>{location.name}</Link>
          </h2>
          <p className="pl-addr">{formatAddress(location)}</p>
        </div>
        {state !== "unset" && (
          <div className="pl-status">
            <span className="status">{availability.label}</span>
            <span className="pl-slots">{availability.text}</span>
          </div>
        )}
      </div>

      <ul className="pl-rates" aria-label="Prices per hour">
        <li>
          <i className="fa-solid fa-car" aria-hidden="true"></i>
          <span>4-wheeler</span>
          <b>{formatAmount(location.rate4w)}</b>
          <small>/hr</small>
        </li>
        <li>
          <i className="fa-solid fa-motorcycle" aria-hidden="true"></i>
          <span>2-wheeler</span>
          <b>{formatAmount(location.rate2w)}</b>
          <small>/hr</small>
        </li>
      </ul>
      {location.is24x7 && <span className="pl-tag">Open 24/7</span>}

      {state === "unset" ? (
        <p className="pl-unset">{STATE_LABEL.unset}</p>
      ) : (
        <div
          className="pl-bar"
          role="img"
          aria-label={`${availability.text} right now`}
        >
          <div style={{ width: `${availability.percentUsed}%` }}></div>
        </div>
      )}

      <div className="pl-actions">
        <button
          type="button"
          className={`pl-cta ${cta.kind}`}
          onClick={() => onBook(location)}
        >
          {cta.label}
        </button>
        <Link href={`/parking/${location.id}`} className="pl-more">
          Details
        </Link>
      </div>
    </li>
  );
}

// Choosing a time happens right here on the list, in a panel over the page,
// so the visitor never has to go through the details page to book.
function BookingPanel({ location, returnTo, onClose }) {
  const closeRef = useRef(null);

  useEffect(() => {
    closeRef.current?.focus();
    function onKey(e) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);

  return (
    <div className="pl-overlay" onClick={onClose}>
      <div
        className="pl-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pl-panel-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="pl-panel-head">
          <div>
            <h2 id="pl-panel-title">{location.name}</h2>
            <p className="pl-addr">{formatAddress(location)}</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="pl-close"
            aria-label="Close"
            onClick={onClose}
          >
            <i className="fa-solid fa-xmark" aria-hidden="true"></i>
          </button>
        </div>
        <BookingQuote
          locationId={location.id}
          availability={availabilityOf(location)}
          returnTo={returnTo}
          heading="Choose your time"
        />
      </div>
    </div>
  );
}

function ParkingBrowser() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlQuery = searchParams.get("q") ?? "";
  const bookId = searchParams.get("book");
  const { user, loading: authLoading } = useAuth();

  const [input, setInput] = useState(urlQuery);
  const [query, setQuery] = useState(urlQuery.trim());
  // The last query this page itself wrote to the URL, so we can tell our own
  // URL updates apart from a change made elsewhere (e.g. the navbar search).
  const lastPushed = useRef(urlQuery.trim());

  // URL changed from outside (navbar search, back/forward): follow it.
  useEffect(() => {
    const next = urlQuery.trim();
    if (next === lastPushed.current) return;
    lastPushed.current = next;
    setInput(urlQuery);
    setQuery(next);
  }, [urlQuery]);

  // Debounced typing: commit the search and keep ?q= in the URL.
  useEffect(() => {
    const next = input.trim();
    if (next === query) return;
    const timer = setTimeout(() => {
      lastPushed.current = next;
      setQuery(next);
      router.replace(
        next ? `/parking?q=${encodeURIComponent(next)}` : "/parking",
        { scroll: false }
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [input, query, router]);

  const { data, loading, error, refresh } = usePublicParking({
    search: query,
    limit: RESULT_LIMIT,
  });

  const listUrl = useCallback(
    (book) => {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (book) params.set("book", book);
      const qs = params.toString();
      return qs ? `/parking?${qs}` : "/parking";
    },
    [query]
  );

  // "Book a slot": logged in -> open the time picker here. Logged out -> log
  // in, then come straight back to this list with the picker open.
  function handleBook(location) {
    if (authLoading) return;
    if (!user) {
      router.push(
        `/login?next=${encodeURIComponent(listUrl(location.id))}`
      );
      return;
    }
    router.replace(listUrl(location.id), { scroll: false });
  }

  const closePanel = useCallback(() => {
    router.replace(listUrl(null), { scroll: false });
  }, [router, listUrl]);

  const bookLocation =
    bookId && data ? data.find((l) => l.id === bookId) ?? null : null;

  function submitNow(e) {
    e.preventDefault();
    const next = input.trim();
    lastPushed.current = next;
    setQuery(next);
    router.replace(
      next ? `/parking?q=${encodeURIComponent(next)}` : "/parking",
      { scroll: false }
    );
  }

  let content;
  if (error && !data) {
    content = (
      <div className="parking-state" role="alert">
        <h2>Couldn’t load parking</h2>
        <p>Something went wrong while loading parking locations.</p>
        <button type="button" className="btn btn-secondary parking-retry" onClick={refresh}>
          Try again
        </button>
      </div>
    );
  } else if (loading && !data) {
    content = (
      <div className="parking-grid" aria-hidden="true">
        <div className="parking-skeleton"></div>
        <div className="parking-skeleton"></div>
        <div className="parking-skeleton"></div>
      </div>
    );
  } else if (data && data.length === 0) {
    content = (
      <div className="parking-state">
        {query ? (
          <>
            <h2>No results for “{query}”</h2>
            <p>Try a different name, area, city or address.</p>
          </>
        ) : (
          <>
            <h2>No parking available yet</h2>
            <p>Approved parking locations will appear here.</p>
          </>
        )}
      </div>
    );
  } else if (data) {
    content = (
      <>
        <ul className="pl-list">
          {data.map((location) => (
            <ParkingCard
              key={location.id}
              location={location}
              onBook={handleBook}
            />
          ))}
        </ul>
        {data.length >= RESULT_LIMIT && (
          <p className="parking-note">
            Showing the first {RESULT_LIMIT} locations. Use search to narrow the
            results.
          </p>
        )}
      </>
    );
  }

  let countText = "";
  if (data) {
    countText = `${data.length} parking location${data.length === 1 ? "" : "s"}${
      query ? ` for “${query}”` : ""
    }`;
  } else if (loading) {
    countText = "Loading parking…";
  }

  return (
    <main className="parking-page" aria-busy={loading}>
      <div className="parking-wrap">
        <h1 className="parking-title">Find Parking</h1>
        <p className="parking-subtitle">
          Availability shown for right now through the next hour.
        </p>

        <form className="parking-search" onSubmit={submitNow} role="search">
          <div className="search-wrapper">
            <input
              type="text"
              className="search-input"
              placeholder="Search by name, area or address..."
              aria-label="Search parking by name, area or address"
              maxLength={100}
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
            <button type="submit" className="search-btn" aria-label="Search">
              <i className="fas fa-search"></i>
            </button>
          </div>
        </form>

        <p className="parking-count" aria-live="polite">
          {countText}
        </p>

        {content}
      </div>
      {bookLocation && (
        <BookingPanel
          location={bookLocation}
          returnTo={listUrl(bookLocation.id)}
          onClose={closePanel}
        />
      )}
    </main>
  );
}

export default function ParkingPage() {
  return (
    <>
      <Navbar />
      <Suspense
        fallback={
          <main className="parking-page">
            <div className="parking-wrap">
              <p className="parking-count">Loading parking…</p>
            </div>
          </main>
        }
      >
        <ParkingBrowser />
      </Suspense>
    </>
  );
}
