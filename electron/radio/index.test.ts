import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }));

import { listenLimit, maxWorkers, STREAMS_PER_WORKER } from '../../shared/radio';
import { pickWorker } from './index';

describe('radio worker pool', () => {
  it('fills a worker before making another, and shares the rest when no more may be made', () => {
    expect(pickWorker([], 4, 6)).toBeNull();
    expect(pickWorker([3], 4, 6)).toBe(0);
    expect(pickWorker([4], 4, 6)).toBeNull();
    expect(pickWorker([4, 2], 4, 6)).toBe(1);
    expect(pickWorker([4, 4], 4, 2)).toBe(0);
    expect(pickWorker([5, 4], 4, 2)).toBe(1);
  });

  it('gives a whole field of 22 its workers on a machine with the cores', () => {
    const loads: number[] = [];
    for (let i = 0; i < 22; i++) {
      const at = pickWorker(loads, STREAMS_PER_WORKER, maxWorkers(16));
      if (at == null) loads.push(1);
      else loads[at] += 1;
    }
    expect(loads).toEqual([3, 3, 3, 3, 3, 3, 3, 1]);
    expect(maxWorkers(2)).toBe(1);
    expect(maxWorkers(4)).toBe(3);
  });

  it('limits listening to what the workers keep up with, and 6 at most', () => {
    expect(listenLimit(16)).toBe(6);
    expect(listenLimit(4)).toBe(6);
    expect(listenLimit(3)).toBe(6);
    expect(listenLimit(2)).toBe(3);
    expect(listenLimit(1)).toBe(3);
  });
});
