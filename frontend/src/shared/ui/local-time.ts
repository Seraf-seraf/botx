const day = new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long'});
const clock = new Intl.DateTimeFormat('ru-RU', {hour: '2-digit', minute: '2-digit'});
const stamp = new Intl.DateTimeFormat('ru-RU', {dateStyle: 'short', timeStyle: 'short'});

export function localDate(at: number): string {
  return day.format(at);
}

export function localTime(at: number): string {
  return clock.format(at);
}

export function localDateTime(at: number | undefined): string {
  return at === undefined ? '—' : localDate(at) + ', ' + localTime(at);
}

export function sameLocalDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

export function settlementStart(day: string): string {
  return day + 'T00:00:00Z';
}

export function localSettlementStart(day: string): string {
  const start = Date.parse(settlementStart(day));
  return Number.isFinite(start) ? stamp.format(start) : '—';
}

export function localSettlementPeriod(day: string): string {
  const start = new Date(settlementStart(day));
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return [start, end].map((at: Date): string => stamp.format(at).replace(', ', ',\u00a0')).join(' – ');
}
