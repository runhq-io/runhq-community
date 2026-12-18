/** When a message was written, as a thread shows it beside the message. */

const clock = (at: Date): string => at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** "2:10 PM" today, "Tue 2:10 PM" this week, "Sep 3, 2:10 PM" before. */
export function messageTime(iso: string | number, now: number = Date.now()): string {
  const at = new Date(iso);
  if (at.toDateString() === new Date(now).toDateString()) return clock(at);
  const days = (now - at.getTime()) / 86_400_000;
  if (days < 6) return `${at.toLocaleDateString(undefined, { weekday: 'short' })} ${clock(at)}`;
  return `${at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${clock(at)}`;
}
