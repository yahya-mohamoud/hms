import { PageTitle, Loading, ErrorPanel, Card, Empty, Badge, Modal, Field } from "../../components/ui";
import { useLoad } from "../../hooks/useLoad";
import { post } from "../../lib/api";
import { guestName, dateLabel, money } from "../../lib/domain";
import { type Stay, type RoomAssignment } from "../../types";
import { Plus, CreditCard, Check, CalendarPlus } from "lucide-react";
import { useState, type FormEvent } from "react";

// Stay checkout values are hotel calendar dates, not instants in the device timezone.
function addDateOnlyDays(value: string, amount: number) {
  const date = new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

export function InHousePage({
  openFolio,
  flash,
}: {
  openFolio: (s: Stay) => void;
  flash: (s: string) => void;
}) {
  const {
    data: stays,
    loading,
    error,
    reload,
  } = useLoad<Stay[]>("/stays/in-house");
  const [checkingOut, setCheckingOut] = useState<{ stay: Stay; assignment: RoomAssignment } | null>(null);
  const [extending, setExtending] = useState<{ stay: Stay; assignment: RoomAssignment } | null>(null);
  return (
    <>
      <PageTitle
        eyebrow="GUEST SERVICES"
        title="Guests in-house"
        subtitle="Active stays, folios and room assignments."
        action={
          <button
            className="primary-button"
            onClick={() =>
              window.dispatchEvent(new CustomEvent("hms:open-walkin"))
            }
          >
            <Plus size={16} /> Walk-in check-in
          </button>
        }
      />
      {loading ? (
        <Loading />
      ) : !stays ? (
        <ErrorPanel message={error} />
      ) : stays.length === 0 ? (
        <Card>
          <Empty
            title="No guests checked in"
            copy="New arrivals will show up here after check-in."
          />
        </Card>
      ) : (
        <div className="inhouse-grid">
          {stays.map((s) => (
            <Card className="inhouse-card" key={s.id}>
              <div className="inhouse-card-top">
                <div className="avatar avatar-guest">
                  {s.guest.firstName[0]}
                  {s.guest.lastName[0]}
                </div>
                <Badge value="OCCUPIED" />
              </div>
              <h3>{guestName(s.guest)}</h3>
              {(s.assignments ?? []).map((assignment) => (
                <div className="stay-assignment-row" key={assignment.id}>
                  <span className="inhouse-room">Room {assignment.room.number} · {assignment.room.type}</span>
                  <div className="inhouse-dates">
                    <div><span>CHECKED IN</span><strong>{dateLabel(assignment.checkInDate)}</strong></div>
                    <div><span>EXPECTED OUT</span><strong>{dateLabel(assignment.expectedCheckOut)}</strong></div>
                  </div>
                  <div className="inhouse-actions">
                    <button className="secondary-button" onClick={() => setExtending({ stay: s, assignment })}><CalendarPlus size={15} /> Extend room</button>
                    <button className="small-button" onClick={() => setCheckingOut({ stay: s, assignment })}>Check out room</button>
                  </div>
                </div>
              ))}
              <div className="folio-mini">
                <span>{s.folio?.folioNumber ?? "Folio"} · Balance</span>
                <strong>
                  {money(
                    (s.folio?.items.reduce((n, x) => n + Number(x.amount), 0) ??
                      0) -
                      (s.folio?.payments.reduce(
                        (n, x) => n + Number(x.amount),
                        0,
                      ) ?? 0),
                  )}
                </strong>
              </div>
              <div className="inhouse-actions">
                <button
                  className="secondary-button"
                  onClick={() => openFolio(s)}
                >
                  <CreditCard size={15} /> Folio
                </button>
              </div>
            </Card>
          ))}
        </div>
      )}
      {checkingOut && (
        <CheckOutModal
          stay={checkingOut.stay}
          assignment={checkingOut.assignment}
          hasOtherRooms={(checkingOut.stay.assignments?.length ?? 1) > 1}
          onClose={() => setCheckingOut(null)}
          onCheckedOut={() => {
            setCheckingOut(null);
            reload();
          }}
          openFolio={openFolio}
          flash={flash}
        />
      )}
      {extending && (
        <ExtendStayModal
          stay={extending.stay}
          assignment={extending.assignment}
          onClose={() => setExtending(null)}
          onExtended={() => {
            setExtending(null);
            reload();
          }}
          flash={flash}
        />
      )}
    </>
  );
}

export function ExtendStayModal({
  stay,
  assignment,
  onClose,
  onExtended,
  flash,
}: {
  stay: Stay;
  assignment: RoomAssignment;
  onClose: () => void;
  onExtended: () => void;
  flash: (message: string) => void;
}) {
  const currentCheckout = assignment.expectedCheckOut.slice(0, 10);
  const [newCheckout, setNewCheckout] = useState(addDateOnlyDays(currentCheckout, 1));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const additionalNights = Math.max(
    0,
    Math.round(
      (Date.parse(`${newCheckout}T00:00:00.000Z`) -
        Date.parse(`${currentCheckout}T00:00:00.000Z`)) /
        86400000,
    ),
  );
  const additionalCharge =
    Math.round(Number(assignment.nightlyRate) * 100) * additionalNights / 100;

  async function extend(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError("");
    if (additionalNights < 1) {
      setError("Choose a checkout date later than the current date.");
      return;
    }
    setBusy(true);
    try {
      const result = await post<{
        additionalNights: number;
        chargeAmount: number;
      }>(`/stays/${stay.id}/assignments/${assignment.id}/extend`, {
        newExpectedCheckOut: newCheckout,
      });
      flash(
        `Stay extended by ${result.additionalNights} night${result.additionalNights === 1 ? "" : "s"} · ${money(result.chargeAmount)} added to folio`,
      );
      onExtended();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not extend stay");
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Extend guest stay"
      subtitle={`${guestName(stay.guest)} · Room ${assignment.room.number}`}
      onClose={onClose}
    >
      <form className="modal-form" onSubmit={extend}>
        <div className="stay-extension-current">
          <span>Current expected checkout</span>
          <strong>{dateLabel(currentCheckout, { year: "numeric", month: "short", day: "numeric" })}</strong>
        </div>
        <Field label="New expected checkout">
          <input
            type="date"
            value={newCheckout}
            min={addDateOnlyDays(currentCheckout, 1)}
            onChange={(event) => setNewCheckout(event.target.value)}
            required
          />
        </Field>
        <div className="stay-extension-summary">
          <span>{additionalNights} additional night{additionalNights === 1 ? "" : "s"}</span>
          <strong>{money(additionalCharge)} additional room charge</strong>
          <small>Calculated at {money(assignment.nightlyRate)} per night and added to the existing folio.</small>
        </div>
        {error && <div className="form-error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="secondary-button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={busy || additionalNights < 1}>
            <CalendarPlus size={16} /> {busy ? "Extending…" : "Confirm extension"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function CheckOutModal({
  stay,
  assignment,
  hasOtherRooms,
  onClose,
  onCheckedOut,
  openFolio,
  flash,
}: {
  stay: Stay;
  assignment: RoomAssignment;
  hasOtherRooms: boolean;
  onClose: () => void;
  onCheckedOut: () => void;
  openFolio: (s: Stay) => void;
  flash: (s: string) => void;
}) {
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const charges =
    stay.folio?.items.reduce((n, x) => n + Number(x.amount), 0) ?? 0;
  const paid =
    stay.folio?.payments.reduce((n, x) => n + Number(x.amount), 0) ?? 0;
  const balance = charges - paid;
  const hasOutstanding = !hasOtherRooms && balance !== 0;
  async function checkout(e: FormEvent) {
    e.preventDefault();
    if (hasOutstanding) {
      setError(
        `Outstanding balance of ${money(balance)} must be settled before checkout.`,
      );
      return;
    }
    setBusy(true);
    setError("");
    try {
      await post(`/stays/${stay.id}/assignments/${assignment.id}/check-out`, {
        notes: notes.trim() || undefined,
      });
      flash(
        `${guestName(stay.guest)} checked out of Room ${assignment.room.number} · room marked dirty`,
      );
      onCheckedOut();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not complete check-out",
      );
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Guest check-out"
      subtitle={`${guestName(stay.guest)} · Room ${assignment.room.number}`}
      onClose={onClose}
    >
      <form className="modal-form" onSubmit={checkout}>
        {hasOutstanding ? (
          <div className="card-notice warning">
            <strong>Outstanding balance: {money(balance)}</strong>This stay
            cannot be checked out until the folio is settled to zero. Please
            record payment before finalizing departure.
          </div>
        ) : (
          <div className="card-notice info">
            <strong>{hasOtherRooms ? "Other rooms remain active" : "Folio is settled in full"}</strong>Room {assignment.room.number}{" "}
            will be marked <strong>Dirty</strong>; staff can mark it free from
            the room board when it is ready.
          </div>
        )}
        <Field label="Departure notes (optional)">
          <input
            placeholder="e.g. Keys returned, luggage stored, minibar verified"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            autoFocus={!hasOutstanding}
          />
        </Field>
        {error && <div className="form-error">{error}</div>}
        <div className="modal-actions">
          {hasOutstanding ? (
            <>
              <button
                type="button"
                className="secondary-button"
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={() => {
                  onClose();
                  openFolio(stay);
                }}
              >
                <CreditCard size={15} /> Settle folio
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="secondary-button"
                onClick={onClose}
                disabled={busy}
              >
                Cancel
              </button>
              <button type="submit" className="primary-button" disabled={busy}>
                <Check size={16} />
                {busy ? "Checking out…" : "Complete check-out"}
              </button>
            </>
          )}
        </div>
      </form>
    </Modal>
  );
}
