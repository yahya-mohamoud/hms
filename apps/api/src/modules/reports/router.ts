import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/db.js';
import { HttpError } from '../../lib/errors.js';
import { logActivity } from '../../lib/audit.js';
import { allowRoles } from '../../middleware/auth.js';
import { hotelDateToday, unionNightCount } from '../../lib/date-only.js';

export const reportsRouter = Router();
function day(date: string) { return new Date(`${date}T00:00:00.000Z`); }
reportsRouter.get('/dashboard', allowRoles('ADMIN','MANAGER','RECEPTIONIST'), async (req, res) => {
  const date = typeof req.query.date === 'string' ? z.string().date().parse(req.query.date) : hotelDateToday();
  const start = day(date), end = new Date(start.getTime() + 86400000);
  const [arrivals, departures, occupied, rooms, inHouse, payments, deposits, datedAssignments] = await Promise.all([
    db.reservation.findMany({ where: { arrivalDate: start, status: { in: ['PENDING','CONFIRMED'] } }, include: { guest: true, room: true }, orderBy: { arrivalDate: 'asc' } }),
    db.roomAssignment.findMany({ where: { OR: [{ expectedCheckOut: start }, { actualCheckOut: start }] }, include: { room: true, stay: { include: { guest: true } } } }),
    db.room.count({ where: { status: 'OCCUPIED', active: true } }),
    db.room.findMany({ where: { active: true }, orderBy: { number: 'asc' } }),
    db.stay.count({ where: { status: 'IN_HOUSE' } }),
    db.payment.aggregate({ where: { receivedAt: { gte: start, lt: end }, OR: [{ note: null }, { note: { not: 'Reservation deposit' } }] }, _sum: { amount: true } }),
    db.reservation.aggregate({ where: { depositReceivedAt: { gte: start, lt: end }, depositAmount: { gt: 0 } }, _sum: { depositAmount: true } }),
    db.roomAssignment.findMany({
      where: {
        checkInDate: { lte: start },
        OR: [
          { status: 'IN_HOUSE', expectedCheckOut: { gt: start } },
          { status: 'CHECKED_OUT', actualCheckOut: { gt: start } },
          { status: 'CHECKED_OUT', actualCheckOut: null, expectedCheckOut: { gt: start } },
        ],
      },
      include: { room: true, stay: { include: { guest: true, room: true, folio: true } } },
      orderBy: [{ checkInDate: 'asc' }, { createdAt: 'asc' }],
    }),
  ]);
  const guestsOnDate = new Map<string, { stay: typeof datedAssignments[number]['stay']; assignments: typeof datedAssignments }>();
  for (const assignment of datedAssignments) {
    const record = guestsOnDate.get(assignment.stay.guestId) ?? { stay: assignment.stay, assignments: [] };
    record.assignments.push(assignment);
    guestsOnDate.set(assignment.stay.guestId, record);
  }
  const inHouseGuests = [...guestsOnDate.values()].map(({ stay, assignments }) => ({
    ...stay,
    room: assignments[0]?.room ?? stay.room,
    assignments: assignments.map(({ room, id, stayId, roomId, checkInDate, expectedCheckOut, actualCheckOut, status, nightlyRate }) => ({ id, stayId, roomId, room, checkInDate, expectedCheckOut, actualCheckOut, status, nightlyRate })),
  }));
  res.json({ date, arrivals, departures: departures.map(assignment => ({ ...assignment, guest: assignment.stay.guest, room: assignment.room, checkInAt: assignment.checkInDate })), occupancy: { occupied, total: rooms.length, percent: rooms.length ? Math.round(occupied / rooms.length * 100) : 0 }, inHouse, inHouseGuests, paymentsToday: Number(payments._sum.amount ?? 0) + Number(deposits._sum.depositAmount ?? 0), rooms });
});
reportsRouter.get('/revenue', allowRoles('ADMIN','MANAGER','RECEPTIONIST'), async (req, res) => {
  const d = z.object({ from: z.string().date(), to: z.string().date() }).parse(req.query);
  const from = day(d.from), to = new Date(day(d.to).getTime() + 86400000);
  if (from >= to) throw new HttpError(400, 'Invalid date range');
  const [items, payments, deposits, days, inventory] = await Promise.all([
    db.folioItem.findMany({ where: { postedAt: { gte: from, lt: to } }, include: { folio: { include: { stay: { include: { room: true } } } } } }),
    db.payment.findMany({ where: { receivedAt: { gte: from, lt: to }, OR: [{ note: null }, { note: { not: 'Reservation deposit' } }] } }),
    db.reservation.findMany({ where: { depositReceivedAt: { gte: from, lt: to }, depositAmount: { gt: 0 } }, select: { depositAmount: true, depositMethod: true } }),
    db.roomAssignment.findMany({ where: { checkInDate: { lt: to }, OR: [{ actualCheckOut: null, expectedCheckOut: { gt: from } }, { actualCheckOut: { gt: from } }] }, select: { checkInDate: true, expectedCheckOut: true, actualCheckOut: true } }),
    db.room.count({ where: { active: true } }),
  ]);
  const roomRevenue = items.filter(i => i.type === 'ROOM_CHARGE').reduce((n,i) => n + Number(i.amount),0);
  const otherRevenue = items.filter(i => i.type !== 'ROOM_CHARGE').reduce((n,i) => n + Number(i.amount),0);
  const totalPayments = payments.reduce((n,p) => n + Number(p.amount),0) + deposits.reduce((n,d) => n + Number(d.depositAmount),0);
  const paymentTotals = payments.reduce<Record<string, number>>((totals, payment) => {
    totals[payment.method] = (totals[payment.method] ?? 0) + Number(payment.amount);
    return totals;
  }, {});
  for (const deposit of deposits) paymentTotals[deposit.depositMethod] = (paymentTotals[deposit.depositMethod] ?? 0) + Number(deposit.depositAmount);
  const paymentBreakdown = {
    CASH: paymentTotals.CASH ?? 0,
    COOPAY_EBIRR: paymentTotals.COOPAY_EBIRR ?? 0,
    EBIRR_KAAFI: paymentTotals.EBIRR_KAAFI ?? 0,
    CBE_BANK: paymentTotals.CBE_BANK ?? 0,
    OTHER: (paymentTotals.OTHER ?? 0) + (paymentTotals.MOBILE_MONEY ?? 0) + (paymentTotals.CARD ?? 0) + (paymentTotals.BANK_TRANSFER ?? 0),
  };
  const occupiedNights = days.reduce((total,s) => {
    const start = Math.max(from.getTime(), new Date(s.checkInDate).getTime());
    const end = Math.min(to.getTime(), new Date(s.actualCheckOut ?? s.expectedCheckOut).getTime());
    return total + Math.max(0, Math.ceil((end-start)/86400000));
  },0);
  const availableRoomNights = Math.ceil((to.getTime()-from.getTime())/86400000) * inventory;
  res.json({ from: d.from, to: d.to, roomRevenue, otherRevenue, totalRevenue: roomRevenue + otherRevenue, payments: totalPayments, paymentBreakdown, occupiedNights, occupancyPercent: availableRoomNights ? Math.round(occupiedNights / availableRoomNights * 100) : 0 });
});
reportsRouter.get('/financial-summary', allowRoles('ADMIN', 'MANAGER', 'RECEPTIONIST'), async (req, res) => {
  const d = z.object({ from: z.string().date(), to: z.string().date() }).parse(req.query);
  const from = day(d.from), end = new Date(day(d.to).getTime() + 86400000);
  if (from >= end) throw new HttpError(400, 'Invalid date range');
  const [payments, deposits, items, expenses] = await Promise.all([
    db.payment.findMany({ where: { receivedAt: { gte: from, lt: end }, OR: [{ note: null }, { note: { not: 'Reservation deposit' } }] }, select: { amount: true, method: true, receivedAt: true } }),
    db.reservation.findMany({ where: { depositReceivedAt: { gte: from, lt: end }, depositAmount: { gt: 0 } }, select: { depositAmount: true, depositMethod: true, depositReceivedAt: true } }),
    db.folioItem.findMany({ where: { postedAt: { gte: from, lt: end } }, select: { amount: true, type: true, postedAt: true } }),
    db.expense.findMany({ where: { expenseDate: { gte: from, lt: end }, voidedAt: null }, select: { amount: true, category: true, expenseDate: true } }),
  ]);
  const paymentBreakdown: Record<string, number> = {};
  const expensesByCategory: Record<string, number> = {};
  const addMoney = (left: number, right: number) => Math.round((left + right) * 100) / 100;
  const daily = new Map<string, { date: string; payments: number; roomCharges: number; otherCharges: number; expenses: number }>();
  for (let cursor = from; cursor < end; cursor = new Date(cursor.getTime() + 86400000)) {
    const date = cursor.toISOString().slice(0, 10);
    daily.set(date, { date, payments: 0, roomCharges: 0, otherCharges: 0, expenses: 0 });
  }
  for (const payment of payments) {
    const amount = Number(payment.amount), date = payment.receivedAt.toISOString().slice(0, 10);
    paymentBreakdown[payment.method] = addMoney(paymentBreakdown[payment.method] ?? 0, amount);
    const row = daily.get(date);
    if (row) row.payments = addMoney(row.payments, amount);
  }
  for (const deposit of deposits) {
    if (!deposit.depositReceivedAt) continue;
    const amount = Number(deposit.depositAmount), date = deposit.depositReceivedAt.toISOString().slice(0, 10);
    paymentBreakdown[deposit.depositMethod] = addMoney(paymentBreakdown[deposit.depositMethod] ?? 0, amount);
    const row = daily.get(date);
    if (row) row.payments = addMoney(row.payments, amount);
  }
  for (const item of items) {
    const row = daily.get(item.postedAt.toISOString().slice(0, 10));
    if (row) {
      if (item.type === 'ROOM_CHARGE') row.roomCharges = addMoney(row.roomCharges, Number(item.amount));
      else row.otherCharges = addMoney(row.otherCharges, Number(item.amount));
    }
  }
  for (const expense of expenses) {
    const amount = Number(expense.amount), category = expense.category;
    expensesByCategory[category] = addMoney(expensesByCategory[category] ?? 0, amount);
    const row = daily.get(expense.expenseDate.toISOString().slice(0, 10));
    if (row) row.expenses = addMoney(row.expenses, amount);
  }
  const paymentsTotal = payments.reduce((sum, payment) => addMoney(sum, Number(payment.amount)), 0) + deposits.reduce((sum, deposit) => addMoney(sum, Number(deposit.depositAmount)), 0);
  const expensesTotal = expenses.reduce((sum, expense) => addMoney(sum, Number(expense.amount)), 0);
  const roomRevenue = items.filter(item => item.type === 'ROOM_CHARGE').reduce((sum, item) => addMoney(sum, Number(item.amount)), 0);
  const otherRevenue = items.filter(item => item.type !== 'ROOM_CHARGE').reduce((sum, item) => addMoney(sum, Number(item.amount)), 0);
  res.json({
    from: d.from, to: d.to, paymentsTotal, expensesTotal, netCash: paymentsTotal - expensesTotal,
    roomRevenue, otherRevenue,
    paymentBreakdown, expensesByCategory,
    daily: Array.from(daily.values()).map(row => ({ ...row, netCash: row.payments - row.expenses })),
  });
});
reportsRouter.get('/daily-audits', allowRoles('ADMIN','MANAGER'), async (req, res) => {
  const audits = await db.dailyAudit.findMany({ orderBy: { businessDate: 'desc' }, take: 60 });
  res.json(audits);
});
reportsRouter.get('/guest-insights', allowRoles('ADMIN','MANAGER'), async (_req, res) => {
  const guests = await db.guest.findMany({ include: { stays: { where: { status: 'CHECKED_OUT' }, orderBy: { checkOutAt: 'desc' }, include: { assignments: true, folio: { include: { payments: true } } } } } });
  const ranked = guests.map(g => {
    const stays = g.stays;
    const nights = stays.reduce((sum,stay) => sum + unionNightCount(stay.assignments.map(assignment => ({ start: assignment.checkInDate, end: assignment.actualCheckOut ?? assignment.expectedCheckOut }))),0);
    const revenue = stays.reduce((sum,s) => sum + (s.folio?.payments.reduce((p,x) => p+Number(x.amount),0) ?? 0),0);
    return { id: g.id, name: `${g.firstName} ${g.lastName}`, phone: g.phone, totalStays: stays.length, totalNights: nights, totalSpent: revenue, lastStayDate: stays[0]?.checkOutAt ?? null };
  }).filter(g => g.totalStays > 0);
  res.json({ topByStays: [...ranked].sort((a,b) => b.totalStays-a.totalStays).slice(0,10), topByNights: [...ranked].sort((a,b) => b.totalNights-a.totalNights).slice(0,10), topByRevenue: [...ranked].sort((a,b) => b.totalSpent-a.totalSpent).slice(0,10), repeatGuests: ranked.filter(g => g.totalStays >= 2).sort((a,b) => b.totalStays-a.totalStays), recentRepeatGuests: ranked.filter(g => g.totalStays >= 2).sort((a,b) => new Date(b.lastStayDate ?? 0).getTime()-new Date(a.lastStayDate ?? 0).getTime()).slice(0,10) });
});
reportsRouter.get('/audit-log', allowRoles('ADMIN'), async (req, res) => {
  const items = await db.activityLog.findMany({ include: { user: { select: { name: true, email: true, role: true } } }, orderBy: { createdAt: 'desc' }, take: Math.min(Number(req.query.limit) || 100, 500) });
  res.json(items);
});
reportsRouter.post('/daily-close', allowRoles('ADMIN','MANAGER','RECEPTIONIST'), async (req, res) => {
  const { businessDate, notes } = z.object({ businessDate: z.string().date(), notes: z.string().max(2000).optional() }).parse(req.body);
  const start = day(businessDate), end = new Date(start.getTime()+86400000);
  const existing = await db.dailyAudit.findUnique({ where: { businessDate: start } });
  const [inventory, occupiedStays, arrivals, departures, otherCharges, tenderTotals, deposits, folios, expenses] = await Promise.all([
    db.room.count({ where: { active: true } }),
    db.roomAssignment.findMany({ where: { checkInDate: { lte: start }, OR: [{ actualCheckOut: null, expectedCheckOut: { gt: start } }, { actualCheckOut: { gt: start } }] }, select: { roomId: true, nightlyRate: true } }),
    db.roomAssignment.count({ where: { checkInDate: start } }),
    db.roomAssignment.count({ where: { actualCheckOut: start } }),
    db.folioItem.aggregate({ where: { type: { not: 'ROOM_CHARGE' }, postedAt: { gte: start, lt: end } }, _sum: { amount: true } }),
    db.payment.groupBy({ by: ['method'], where: { receivedAt: { gte: start, lt: end }, OR: [{ note: null }, { note: { not: 'Reservation deposit' } }] }, _sum: { amount: true } }),
    db.reservation.findMany({ where: { depositReceivedAt: { gte: start, lt: end }, depositAmount: { gt: 0 } }, select: { depositAmount: true, depositMethod: true } }),
    db.folio.findMany({ where: { status: 'OPEN' }, include: { items: true, payments: true } }),
    db.expense.aggregate({ where: { expenseDate: start, voidedAt: null }, _sum: { amount: true } }),
  ]);
  const outstanding = folios.reduce((total,f) => total + f.items.reduce((n,i) => n+Number(i.amount),0) - f.payments.reduce((n,p) => n+Number(p.amount),0),0);
  const roomRevenue = occupiedStays.reduce((total, assignment) => total + Number(assignment.nightlyRate), 0);
  const occupiedRooms = new Set(occupiedStays.map(assignment => assignment.roomId)).size;
  const paymentsByMethod = Object.fromEntries(tenderTotals.map(row => [row.method, Number(row._sum.amount ?? 0)]));
  for (const deposit of deposits) paymentsByMethod[deposit.depositMethod] = (paymentsByMethod[deposit.depositMethod] ?? 0) + Number(deposit.depositAmount);
  const paymentsTotal = Object.values(paymentsByMethod).reduce((total, amount) => total + amount, 0);
  const expensesTotal = Number(expenses._sum.amount ?? 0);
  const data = {
    openingRooms: inventory, occupiedRooms, arrivals, departures,
    roomRevenue, otherRevenue: otherCharges._sum.amount ?? 0, paymentsTotal, outstandingTotal: outstanding,
    expensesTotal, netCash: paymentsTotal - expensesTotal,
    cashPayments: paymentsByMethod.CASH ?? 0,
    coopayEbirrPayments: paymentsByMethod.COOPAY_EBIRR ?? 0,
    ebirrKaafiPayments: paymentsByMethod.EBIRR_KAAFI ?? 0,
    cbeBankPayments: paymentsByMethod.CBE_BANK ?? 0,
    otherPayments: (paymentsByMethod.OTHER ?? 0) + (paymentsByMethod.MOBILE_MONEY ?? 0) + (paymentsByMethod.CARD ?? 0) + (paymentsByMethod.BANK_TRANSFER ?? 0),
    mobileMoneyPayments: paymentsByMethod.MOBILE_MONEY ?? 0,
    cardPayments: paymentsByMethod.CARD ?? 0, bankTransferPayments: paymentsByMethod.BANK_TRANSFER ?? 0,
    averageDailyRate: occupiedRooms ? roomRevenue / occupiedRooms : 0,
    revenuePerAvailableRoom: inventory ? roomRevenue / inventory : 0,
    closedById: req.user?.id, notes: notes ?? null,
  };
  const report = await db.dailyAudit.upsert({
    where: { businessDate: start },
    create: { businessDate: start, ...data },
    update: { ...data, closedAt: new Date() },
  });
  await logActivity(req, 'daily.close_completed', 'DailyAudit', report.id, { businessDate, refreshed: Boolean(existing) });
  res.json({ ...report, alreadyClosed: Boolean(existing) });
});
