import { describe, expect, it } from 'vitest';
import { PERSONAL_BADGES } from '../src/features/achievements/rules';
import {
  dayStart, groupZone, localStamp, localTime, zonedBadge, zoneLabel,
} from '../src/features/achievements/time-zone';

const rule = (id: string, zone?: string) => zonedBadge(PERSONAL_BADGES.find(b => b.id === id)!, zone).description;

describe('achievement group time zone', () => {
  it('defaults to Moscow and labels zones relative to it', () => {
    expect(groupZone(undefined).id).toBe('Europe/Moscow');
    expect(groupZone('Mars/Olympus').id).toBe('Europe/Moscow');
    expect(zoneLabel('Europe/Moscow')).toBe('МСК');
    expect(zoneLabel('Europe/Kaliningrad')).toBe('МСК−1');
    expect(zoneLabel('Asia/Vladivostok')).toBe('МСК+7');
    expect(zoneLabel('UTC')).toBe('UTC');
    expect(zoneLabel('Asia/Omsk', 'en')).toBe('MSK+3');
  });

  it('converts exact UTC hours to local dates and clocks', () => {
    expect(localTime('2026-12-31', 21, 'Europe/Moscow')).toEqual({ day: '2027-01-01', hour: 0 });
    expect(localTime('2026-12-01', 2, 'Europe/Kaliningrad')).toEqual({ day: '2026-12-01', hour: 4 });
    expect(localStamp(Date.parse('2026-12-03T22:30:00Z') / 1000, 'Europe/Moscow')).toBe('2026-12-04 01:30');
    expect(dayStart('Europe/Moscow')).toBe('03:00');
  });

  it('describes the fixed UTC time slots in the group zone', () => {
    expect(rule('night-shift')).toBe('Написать в 01:00–07:59 МСК в три даты за 28 дней.');
    expect(rule('three-shifts')).toBe('Три разных дня и три разных периода за 28 дней: 08–14, 15–19, 20–00 и 01–07 МСК.');
    expect(rule('tomorrow', 'UTC')).toBe('Написать в два дня подряд. Сутки начинаются в 00:00 UTC.');
    for (const badge of PERSONAL_BADGES) expect(zonedBadge(badge, 'Asia/Irkutsk').description).not.toMatch(/[{}]/);
  });
});
