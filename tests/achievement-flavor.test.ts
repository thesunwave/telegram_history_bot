import { describe, expect, it } from 'vitest';
import { awardLine, badgeFlavor } from '../src/features/achievements/flavor';
import { COMEBACK, GROUP_BADGES, DAILY_PERSONAL_BADGES } from '../src/features/achievements/rules';
import { CONVERSATION_BADGES } from '../src/features/achievements/social-score';

describe('badge flavor lines', () => {
  it('gives every regular badge a human line', () => {
    for (const badge of [...GROUP_BADGES, ...DAILY_PERSONAL_BADGES, ...CONVERSATION_BADGES]) {
      expect(badgeFlavor(badge.id), badge.id).toBeTruthy();
    }
  });

  it('drops results that only repeat dates and keeps real evidence', () => {
    expect(awardLine('tomorrow', '2026-12-01 — 2026-12-02')).toBe('Два дня подряд в чате. Привычка формируется.');
    expect(awardLine('three-shifts', 'Разных смен: 3')).toBe('Утро, день, ночь — всегда на связи.\nРазных смен: 3');
    expect(awardLine(COMEBACK.id, '45 дн. тишины')).toBe('45 дн. тишины');
  });
});
