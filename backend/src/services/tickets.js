import ExcelJS from 'exceljs';
import QRCode from 'qrcode';
import { Booking, Event } from '../models/index.js';
import { eventTransaction, readSnapshot, owner, fail } from './transaction.js';
export async function checkIn(eventId, userId, token) {
  return eventTransaction(eventId, async (e, s, now) => {
    owner(e, userId);
    if (['DRAFT', 'CANCELLED'].includes(e.lifecycle))
      fail(409, 'INVALID_TICKET', 'Ticket is not valid for this event.');
    const b = await Booking.findOne({ eventId, ticketToken: token, status: 'CONFIRMED' }).session(
      s
    );
    if (!b) fail(409, 'INVALID_TICKET', 'Ticket is not valid for this event.');
    if (b.checkedInAt) fail(409, 'ALREADY_CHECKED_IN', 'This ticket was already checked in.');
    const result = await Booking.updateOne(
      { _id: b._id, checkedInAt: { $exists: false } },
      { $set: { checkedInAt: now, checkedInBy: userId } },
      { session: s }
    );
    if (!result.modifiedCount)
      fail(409, 'ALREADY_CHECKED_IN', 'This ticket was already checked in.');
    return { name: b.participantName, seatLabel: b.seatLabel, checkedInAt: now };
  });
}
export async function exportParticipants(eventId, userId) {
  const { event, bookings } = await readSnapshot(async (s) => {
    const event = await Event.findById(eventId).session(s);
    if (!event) fail(404, 'NOT_FOUND', 'Event not found.');
    owner(event, userId);
    if (event.lifecycle === 'CANCELLED')
      fail(409, 'CANCELLED', 'Export is unavailable for a cancelled event.');
    const bookings = await Booking.find({ eventId, status: 'CONFIRMED' })
      .sort({ issuedAt: 1, _id: 1 })
      .select('participantName participantEmail seatLabel checkedInAt')
      .session(s);
    return { event, bookings };
  });
  const wb = new ExcelJS.Workbook(),
    ws = wb.addWorksheet('Participants');
  ws.columns = [
    { header: 'S.No.', key: 'number', width: 10 },
    { header: 'Participant name', key: 'name', width: 32 },
    { header: 'Email', key: 'email', width: 40 },
    ...(event.mode === 'SEATED' ? [{ header: 'Seat', key: 'seat', width: 12 }] : []),
    { header: 'Checked in', key: 'check', width: 18 }
  ];
  ws.getRow(1).font = { bold: true };
  bookings.forEach((b, i) =>
    ws.addRow({
      number: i + 1,
      name: b.participantName,
      email: b.participantEmail,
      seat: b.seatLabel,
      check: b.checkedInAt ? 'Yes' : 'No'
    })
  );
  return wb.xlsx.writeBuffer();
}
export async function ticketDetails(booking, event) {
  const valid = booking.status === 'CONFIRMED' && event.lifecycle !== 'CANCELLED';
  return {
    id: booking.id,
    eventId: event.id,
    title: event.title,
    venue: event.venue,
    startsAt: event.startsAt,
    timeZone: event.timeZone,
    slug: event.slug,
    participantName: booking.participantName,
    seatLabel: booking.seatLabel,
    status: valid ? 'CONFIRMED' : 'CANCELLED',
    checkedInAt: booking.checkedInAt,
    canCancel:
      valid && event.allowCancellation && !booking.checkedInAt && new Date() < event.startsAt,
    ...(valid
      ? {
          token: booking.ticketToken,
          qr: await QRCode.toDataURL(booking.ticketToken, { margin: 3, width: 260 })
        }
      : {})
  };
}
