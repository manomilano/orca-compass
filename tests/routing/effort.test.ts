import { describe, expect, it } from 'vitest';
import { DEMAND_EFFORT, parseDemand, parseEffort, snapEffort } from '../../src/routing/effort.js';
import { DEMANDS } from '../../src/types.js';

describe('effort', () => {
  it('snaps to the target, then nearest lower, then lowest higher', () => {
    expect(snapEffort('xhigh', ['low', 'medium', 'high', 'xhigh', 'max'])).toBe('xhigh');
    expect(snapEffort('xhigh', ['low', 'medium', 'high'])).toBe('high');
    expect(snapEffort('low', ['high', 'max'])).toBe('high');
    expect(snapEffort('medium', [])).toBeNull();
  });

  it('maps effort demand to effort per policy, never to max', () => {
    expect(DEMAND_EFFORT.balanced).toEqual({ low: 'low', mid: 'medium', high: 'high', top: 'xhigh' });
    expect(DEMAND_EFFORT.quality).toEqual({ low: 'low', mid: 'medium', high: 'xhigh', top: 'xhigh' });
    expect(DEMAND_EFFORT.efficient).toEqual({ low: 'low', mid: 'low', high: 'medium', top: 'high' });
    for (const policy of Object.values(DEMAND_EFFORT)) expect(Object.values(policy)).not.toContain('max');
  });

  it('parses provider spellings and rejects ultra', () => {
    expect(parseEffort('extra-high')).toBe('xhigh');
    expect(parseEffort('HIGH')).toBe('high');
    expect(parseEffort('ultra')).toBeUndefined();
    expect(parseEffort('bogus')).toBeUndefined();
  });

  it('parses the four demands whatever their case or surrounding spaces', () => {
    for (const demand of DEMANDS) expect(parseDemand(demand)).toBe(demand);
    expect(DEMANDS).toEqual(['low', 'mid', 'high', 'top']);
    expect(parseDemand('MID')).toBe('mid');
    expect(parseDemand(' Top ')).toBe('top');
  });

  it('reads the earlier demand names as mid and top', () => {
    expect(parseDemand('moderate')).toBe('mid');
    expect(parseDemand('exceptional')).toBe('top');
    expect(parseDemand('Moderate')).toBe('mid');
    expect(parseDemand(' EXCEPTIONAL ')).toBe('top');
  });

  it.each(['', '   ', 'medium', 'min', 'xhigh', 'max', 'frontier', 'bogus', 'mid,high'])('rejects "%s" as a demand', (value) => {
    expect(parseDemand(value)).toBeUndefined();
  });
});
