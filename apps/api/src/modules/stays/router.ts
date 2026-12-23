import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '../../lib/db.js';
import { HttpError } from '../../lib/errors.js';
import { logActivity } from '../../lib/audit.js';
import { allowRoles } from '../../middleware/auth.js';
import { formatDateOnly, hotelDateToday, nightsBetween, parseDateOnly } from '../../lib/date-only.js';

export const staysRouter = Router();
const folioInclude = { items: { orderBy: { postedAt: 'asc' as const } }, payments: { orderBy: { receivedAt: 'asc' as const } } };
const daySchema = z.string().date();
const asDate = parseDateOnly;
const dayText = formatDateOnly;
const daysBetween = nightsBetween;
const hotelToday = hotelDateToday;
async function serializable<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>, conflictMessage: string): Promise<T> {
  try {
    return await db.$transaction(operation, { isolationLevel: 'Serializable' });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') throw new HttpError(409, conflictMessage);
    throw error;
  }
}
function legacySummary(active: { roomId: string; expectedCheckOut: Date; nightlyRate: Prisma.Decimal }[]) {
  const first = active[0];
  return first ? { roomId: first.roomId, expectedCheckOut: first.expectedCheckOut, nightlyRate: first.nightlyRate } : null;
}
async function refreshStaySummary(tx: Prisma.TransactionClient, stayId: string) {
  const active = await tx.roomAssignment.findMany({ where: { stayId, status: 'IN_HOUSE' }, orderBy: [{ checkInDate: 'asc' }, { createdAt: 'asc' }] });
  const summary = legacySummary(active);
  if (summary) await tx.stay.update({ where: { id: stayId }, data: summary });
  else await tx.stay.update({ where: { id: stayId }, data: { status: 'CHECKED_OUT', checkOutAt: new Date() } });
  return active;
}
async function ensureAssignmentAvailable(tx: Prisma.TransactionClient, roomId: string, from: string, to: string, excludedReservationId?: string) {
  const occupied = await tx.roomAssignment.findFirst({
    // A room remains occupied until staff records checkout, even if the planned
    // date has passed. Reservation checks below still use date intervals.
    where: { roomId, status: 'IN_HOUSE' },
    select: { id: true },
  });
  if (occupied) throw new HttpError(409, 'Room is occupied during those dates');
  const reservation = await tx.reservation.findFirst({
    where: { roomId, id: excludedReservationId ? { not: excludedReservationId } : undefined, status: { notIn: ['CANCELLED', 'NO_SHOW'] }, arrivalDate: { lt: asDate(to) }, departureDate: { gt: asDate(from) } },
    select: { id: true, arrivalDate: true },
  });
  if (reservation) throw new HttpError(409, `Room has a reservation beginning ${dayText(reservation.arrivalDate)} during this assignment`);
}

staysRouter.get('/in-house', allowRoles('ADMIN','MANAGER','RECEPTIONIST'), async (_req, res) => {
  const stays = await db.stay.findMany({ where: { status: 'IN_HOUSE' }, include: { guest: true, room: true, assignments: { where: { status: 'IN_HOUSE' }, include: { room: true }, orderBy: { checkInDate: 'asc' } }, folio: { include: folioInclude } }, orderBy: { checkInAt: 'asc' } });
  res.json(stays);
});
staysRouter.get('/:id', allowRoles('ADMIN','MANAGER','RECEPTIONIST'), async (req, res) => {
  const stay = await db.stay.findUnique({ where: { id: String(req.params.id) }, include: { guest: true, room: true, assignments: { include: { room: true }, orderBy: { checkInDate: 'asc' } }, folio: { include: { ...folioInclude, stay: true } }, roomMoves: true } });
  if (!stay) throw new HttpError(404, 'Stay not found');
  res.json(stay);
});

const assignmentInput = z.object({ roomId: z.string().min(1), expectedCheckOut: daySchema, nightlyRate: z.number().nonnegative().refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-8, 'Use no more than two decimal places').optional() });
staysRouter.post('/check-in', allowRoles('ADMIN','MANAGER','RECEPTIONIST'), async (req, res) => {
  const d = z.object({
    reservationId: z.string().optional(), guestId: z.string().optional(), guest: z.object({ firstName: z.string().min(1), lastName: z.string().min(1), phone: z.string().optional(), nationality: z.string().optional() }).optional(),
    rooms: z.array(assignmentInput).min(1).max(12).optional(), roomId: z.string().optional(), expectedCheckOut: daySchema.optional(), nightlyRate: z.number().nonnegative().refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-8, 'Use no more than two decimal places').optional(),
    adults: z.number().int().min(1).default(1), children: z.number().int().min(0).default(0), idType: z.enum(['NATIONAL_ID','PASSPORT','DRIVERS_LICENSE','EMPLOYEE_ID','OTHER']).optional(), idNumber: z.string().max(100).optional(), notes: z.string().max(2000).optional(),
  }).refine(x => !!x.reservationId || !!x.guestId || !!x.guest, 'Choose a reservation or guest').refine(x => x.rooms?.length || (x.roomId && x.expectedCheckOut), 'Choose at least one room and expected departure').parse(req.body);
  const requestedRooms = d.rooms?.length ? d.rooms : [{ roomId: d.roomId!, expectedCheckOut: d.expectedCheckOut!, nightlyRate: d.nightlyRate }];
  if (new Set(requestedRooms.map(x => x.roomId)).size !== requestedRooms.length) throw new HttpError(400, 'Each selected room must be different');
  const today = hotelToday();
  for (const assignment of requestedRooms) if (assignment.expectedCheckOut <= today) throw new HttpError(400, 'Expected departure must be after today');
  let result;
  try {
    result = await db.$transaction(async tx => {
      const reservation = d.reservationId ? await tx.reservation.findUnique({ where: { id: d.reservationId } }) : null;
      if (d.reservationId && !reservation) throw new HttpError(404, 'Reservation not found');
      if (reservation && !['CONFIRMED','PENDING'].includes(reservation.status)) throw new HttpError(409, 'Reservation is not ready for check-in');
      const guestId = reservation?.guestId ?? d.guestId;
      const guest = guestId ? await tx.guest.findUnique({ where: { id: guestId } }) : await tx.guest.create({ data: d.guest! });
      if (!guest) throw new HttpError(404, 'Guest not found');
      const rooms = [] as { id: string; number: string; type: string; baseRate: Prisma.Decimal }[];
      const normalized: { roomId: string; expectedCheckOut: Date; nightlyRate: number }[] = [];
      for (const requested of requestedRooms) {
        const room = await tx.room.findUnique({ where: { id: requested.roomId } });
        if (!room || !room.active) throw new HttpError(404, 'Room not found');
        if (!['AVAILABLE','CLEAN','INSPECTED'].includes(room.status)) throw new HttpError(409, `Room ${room.number} is not available for check-in`);
        await ensureAssignmentAvailable(tx, room.id, today, requested.expectedCheckOut, reservation?.id);
        const rate = requested.nightlyRate ?? (reservation?.roomId === room.id ? Number(reservation.nightlyRate) : Number(room.baseRate));
        if (reservation?.roomId === room.id && Math.round(Number(reservation.depositAmount) * 100) > Math.round(rate * 100) * daysBetween(today, requested.expectedCheckOut)) throw new HttpError(409, 'Reservation deposit exceeds the room charge for this stay; adjust the room rate before check-in');
        normalized.push({ roomId: room.id, expectedCheckOut: asDate(requested.expectedCheckOut), nightlyRate: rate });
        rooms.push(room);
      }
      if (reservation?.roomId && !requestedRooms.some(room => room.roomId === reservation.roomId)) throw new HttpError(409, 'The reserved room must be included in this check-in');
      const first = normalized[0]!;
      const stay = await tx.stay.create({ data: { reservationId: reservation?.id, guestId: guest.id, roomId: first.roomId, expectedCheckOut: first.expectedCheckOut, nightlyRate: first.nightlyRate, adults: d.adults, children: d.children, notes: d.notes } });
      const folio = await tx.folio.create({ data: { folioNumber: `F-${Date.now().toString(36).toUpperCase()}`, stayId: stay.id } });
      const assignments = [];
      for (let index = 0; index < normalized.length; index++) {
        const row = normalized[index]!;
        const room = rooms[index]!;
        const assignment = await tx.roomAssignment.create({ data: { stayId: stay.id, roomId: row.roomId, checkInDate: asDate(today), expectedCheckOut: row.expectedCheckOut, nightlyRate: row.nightlyRate } });
        const nights = daysBetween(today, row.expectedCheckOut);
        await tx.folioItem.create({ data: { folioId: folio.id, roomAssignmentId: assignment.id, type: 'ROOM_CHARGE', description: `Room ${room.number} × ${nights} night${nights === 1 ? '' : 's'}`, quantity: nights, unitPrice: row.nightlyRate, amount: Math.round(row.nightlyRate * nights * 100) / 100, postedById: req.user?.id } });
        await tx.room.update({ where: { id: room.id }, data: { status: 'OCCUPIED' } });
        assignments.push({ ...assignment, room });
      }
      if (reservation && Number(reservation.depositAmount) > 0) await tx.payment.create({ data: { folioId: folio.id, method: reservation.depositMethod, amount: reservation.depositAmount, receivedAt: reservation.depositReceivedAt ?? new Date(), note: 'Reservation deposit', receivedById: req.user?.id } });
      if (reservation) await tx.reservation.update({ where: { id: reservation.id }, data: { status: 'CHECKED_IN', roomId: reservation.roomId ?? first.roomId } });
      if (d.idType || d.idNumber) await tx.guest.update({ where: { id: guest.id }, data: { idType: d.idType, idNumber: d.idNumber } });
      return { stay, folio, guest, rooms, assignments };
    }, { isolationLevel: 'Serializable' });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') throw new HttpError(409, 'Room availability changed during check-in. Refresh and try again.');
    throw error;
  }
  await logActivity(req, 'stay.checked_in', 'Stay', result.stay.id, { roomIds: result.rooms.map(room => room.id) });
  res.status(201).json(result);
});

staysRouter.post('/:id/move-room', allowRoles('ADMIN','MANAGER','RECEPTIONIST'), async (req, res) => {
  const { assignmentId, roomId, reason } = z.object({ assignmentId: z.string().optional(), roomId: z.string(), reason: z.string().max(500).optional() }).parse(req.body);
  const stayId = String(req.params.id);
  const result = await serializable(async tx => {
    const active = await tx.roomAssignment.findMany({ where: { stayId, status: 'IN_HOUSE' }, include: { room: true, stay: { include: { reservation: true, folio: true } } } });
    const current = assignmentId ? active.find(item => item.id === assignmentId) : active.length === 1 ? active[0] : undefined;
    if (!current) throw new HttpError(409, 'Choose the specific room assignment to move');
    if (current.roomId === roomId) throw new HttpError(400, 'Choose a different destination room');
    const room = await tx.room.findUnique({ where: { id: roomId } });
    if (!room || !room.active || !['AVAILABLE','CLEAN','INSPECTED'].includes(room.status)) throw new HttpError(409, 'Destination room is not ready');
    const to = dayText(current.expectedCheckOut);
    const today = hotelToday();
    if (to <= today) throw new HttpError(409, 'Extend the room checkout date before moving this guest');
    await ensureAssignmentAvailable(tx, roomId, today, to, current.stay.reservationId ?? undefined);
    const rate = Math.max(Number(current.nightlyRate), Number(room.baseRate));
    const rateDifference = Math.round((rate - Number(current.nightlyRate)) * 100) / 100;
    const remainingNights = Math.max(0, daysBetween(today, to));
    if (rateDifference > 0 && remainingNights > 0) {
      if (!current.stay.folio || current.stay.folio.status !== 'OPEN') throw new HttpError(409, 'The stay folio is not open for a room-rate adjustment');
    }
    const moveDate = asDate(today);
    const ended = await tx.roomAssignment.updateMany({ where: { id: current.id, status: 'IN_HOUSE' }, data: { status: 'CHECKED_OUT', actualCheckOut: moveDate } });
    if (!ended.count) throw new HttpError(409, 'This room assignment has already changed; refresh and try again');
    await tx.roomMove.create({ data: { stayId, fromRoomId: current.roomId, toRoomId: roomId, reason } });
    const assignment = await tx.roomAssignment.create({ data: { stayId, roomId, checkInDate: moveDate, expectedCheckOut: current.expectedCheckOut, nightlyRate: rate }, include: { room: true } });
    if (rateDifference > 0 && remainingNights > 0) {
      await tx.folioItem.create({ data: { folioId: current.stay.folio!.id, roomAssignmentId: assignment.id, type: 'ROOM_CHARGE', description: `Room rate adjustment after transfer to Room ${room.number} (${remainingNights} remaining night${remainingNights === 1 ? '' : 's'})`, quantity: remainingNights, unitPrice: rateDifference, amount: Math.round(rateDifference * remainingNights * 100) / 100, postedById: req.user?.id } });
    }
    await tx.room.update({ where: { id: current.roomId }, data: { status: 'DIRTY' } });
    await tx.room.update({ where: { id: roomId }, data: { status: 'OCCUPIED' } });
    if (current.stay.reservationId && current.stay.reservation?.roomId === current.roomId) await tx.reservation.update({ where: { id: current.stay.reservationId }, data: { roomId } });
    await refreshStaySummary(tx, stayId);
    return assignment;
  }, 'Room assignment changed during the move. Refresh and try again.');
  await logActivity(req, 'stay.room_moved', 'Stay', stayId, { assignmentId: result.id, roomId });
  res.json(result);
});

staysRouter.post('/:id/assignments/:assignmentId/extend', allowRoles('ADMIN','MANAGER','RECEPTIONIST'), async (req, res) => {
  const { newExpectedCheckOut } = z.object({ newExpectedCheckOut: daySchema }).parse(req.body);
  const stayId = String(req.params.id), assignmentId = String(req.params.assignmentId);
  let result;
  try {
    result = await db.$transaction(async tx => {
      const assignment = await tx.roomAssignment.findFirst({ where: { id: assignmentId, stayId }, include: { room: true, stay: { include: { reservation: true, folio: true, guest: true } } } });
      if (!assignment || assignment.status !== 'IN_HOUSE' || assignment.stay.status !== 'IN_HOUSE') throw new HttpError(409, 'Only an active room assignment can be extended');
      const currentCheckout = dayText(assignment.expectedCheckOut);
      if (newExpectedCheckOut <= currentCheckout) throw new HttpError(400, 'New checkout date must be later than the current expected checkout date');
      if (!assignment.stay.folio || assignment.stay.folio.status !== 'OPEN') throw new HttpError(409, 'This stay does not have an open folio');
      const assignmentConflict = await tx.roomAssignment.findFirst({ where: { id: { not: assignmentId }, roomId: assignment.roomId, status: 'IN_HOUSE' }, select: { id: true } });
      if (assignmentConflict) throw new HttpError(409, `Room ${assignment.room.number} has another active room assignment during the extension`);
      const conflict = await tx.reservation.findFirst({ where: { roomId: assignment.roomId, id: assignment.stay.reservationId ? { not: assignment.stay.reservationId } : undefined, status: { notIn: ['CANCELLED','NO_SHOW'] }, arrivalDate: { lt: asDate(newExpectedCheckOut) }, departureDate: { gt: assignment.expectedCheckOut } }, select: { arrivalDate: true } });
      if (conflict) throw new HttpError(409, `Room ${assignment.room.number} has a reservation beginning ${dayText(conflict.arrivalDate)} before the requested checkout date`);
      const additionalNights = daysBetween(currentCheckout, newExpectedCheckOut);
      const amount = Math.round(Number(assignment.nightlyRate) * additionalNights * 100) / 100;
      const folioItem = await tx.folioItem.create({ data: { folioId: assignment.stay.folio.id, roomAssignmentId: assignment.id, type: 'ROOM_CHARGE', description: `Stay extension · Room ${assignment.room.number} · ${additionalNights} additional night${additionalNights === 1 ? '' : 's'} (${currentCheckout} to ${newExpectedCheckOut})`, quantity: additionalNights, unitPrice: assignment.nightlyRate, amount, postedById: req.user?.id } });
      const updatedAssignment = await tx.roomAssignment.update({ where: { id: assignment.id }, data: { expectedCheckOut: asDate(newExpectedCheckOut) }, include: { room: true } });
      const active = await tx.roomAssignment.findMany({ where: { stayId, status: 'IN_HOUSE' }, orderBy: [{ checkInDate: 'asc' }, { createdAt: 'asc' }] });
      const summary = legacySummary(active);
      if (summary) await tx.stay.update({ where: { id: stayId }, data: summary });
      if (assignment.stay.reservationId && assignment.stay.reservation?.roomId === assignment.roomId) await tx.reservation.update({ where: { id: assignment.stay.reservationId }, data: { departureDate: asDate(newExpectedCheckOut) } });
      return { assignment: updatedAssignment, folioItem, additionalNights, chargeAmount: amount };
    }, { isolationLevel: 'Serializable' });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') throw new HttpError(409, 'The room assignment or reservations changed during this update. Refresh and try again.');
    throw error;
  }
  await logActivity(req, 'stay.room_extended', 'Stay', stayId, { assignmentId, newExpectedCheckOut, additionalNights: result.additionalNights, chargeAmount: result.chargeAmount });
  res.json(result);
});

staysRouter.post('/:id/assignments/:assignmentId/check-out', allowRoles('ADMIN','MANAGER','RECEPTIONIST'), async (req, res) => {
  const { notes } = z.object({ notes: z.string().max(1000).optional() }).parse(req.body ?? {});
  const stayId = String(req.params.id), assignmentId = String(req.params.assignmentId);
  const result = await serializable(async tx => {
    const current = await tx.roomAssignment.findFirst({ where: { id: assignmentId, stayId }, include: { room: true, stay: { include: { reservation: true, folio: { include: { items: true, payments: true } } } } } });
    if (!current || current.status !== 'IN_HOUSE' || current.stay.status !== 'IN_HOUSE') throw new HttpError(409, 'Room assignment is already checked out');
    if (!current.stay.folio) throw new HttpError(409, 'Stay has no folio');
    const otherActive = await tx.roomAssignment.count({ where: { stayId, status: 'IN_HOUSE', id: { not: assignmentId } } });
    const charges = current.stay.folio.items.reduce((n, item) => n + Math.round(Number(item.amount) * 100), 0);
    const paid = current.stay.folio.payments.reduce((n, payment) => n + Math.round(Number(payment.amount) * 100), 0);
    if (!otherActive && charges !== paid) throw new HttpError(409, `Settle the folio to an exact zero balance before final checkout. Current balance: ${(charges - paid) / 100}`);
    const now = new Date();
    const ended = await tx.roomAssignment.updateMany({ where: { id: assignmentId, status: 'IN_HOUSE' }, data: { status: 'CHECKED_OUT', actualCheckOut: asDate(hotelToday()) } });
    if (!ended.count) throw new HttpError(409, 'This room assignment has already changed; refresh and try again');
    const assignment = await tx.roomAssignment.findUniqueOrThrow({ where: { id: assignmentId }, include: { room: true } });
    await tx.room.update({ where: { id: current.roomId }, data: { status: 'DIRTY' } });
    if (current.stay.reservationId && current.stay.reservation?.roomId === current.roomId) await tx.reservation.update({ where: { id: current.stay.reservationId }, data: { status: 'CHECKED_OUT' } });
    if (notes) await tx.stay.update({ where: { id: stayId }, data: { notes: `${current.stay.notes ?? ''}\n${notes}`.trim() } });
    const active = await refreshStaySummary(tx, stayId);
    if (!active.length) await tx.folio.update({ where: { stayId }, data: { status: 'CLOSED', closedAt: now } });
    return { assignment, stayStatus: active.length ? 'IN_HOUSE' : 'CHECKED_OUT', remainingAssignments: active.length };
  }, 'Room assignment changed during checkout. Refresh and try again.');
  await logActivity(req, 'stay.room_checked_out', 'Stay', stayId, { assignmentId, remainingAssignments: result.remainingAssignments });
  res.json(result);
});
