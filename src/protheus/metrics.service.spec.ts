import { MetricsService } from './metrics.service';

jest.mock('systeminformation', () => ({
  cpu: jest.fn(),
  currentLoad: jest.fn(),
  mem: jest.fn(),
  fsSize: jest.fn(),
}));

import * as si from 'systeminformation';

const mocked = si as unknown as {
  cpu: jest.Mock;
  currentLoad: jest.Mock;
  mem: jest.Mock;
  fsSize: jest.Mock;
};

function healthyMocks() {
  mocked.cpu.mockResolvedValue({ brand: 'Teste', physicalCores: 4, cores: 8 });
  mocked.currentLoad.mockResolvedValue({ currentLoad: 12.34 });
  mocked.mem.mockResolvedValue({ total: 8_000, available: 2_000 });
  mocked.fsSize.mockResolvedValue([
    {
      fs: 'C:',
      mount: 'C:\\',
      size: 1_000,
      used: 400,
      available: 600,
      use: 40,
    },
    { fs: 'vazia', mount: 'D:\\', size: 0, used: 0, available: 0, use: 0 },
  ]);
}

describe('MetricsService', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    healthyMocks();
  });

  it('devolve CPU, memória e discos no formato enxuto', async () => {
    const res = await new MetricsService().getSystemMetrics();
    expect(res.cpu).toEqual({
      loadPercent: 12.3,
      physicalCores: 4,
      logicalCores: 8,
    });
    expect(res.memory).toEqual({
      totalBytes: 8_000,
      usedBytes: 6_000,
      freeBytes: 2_000,
      percentUsed: 75,
    });
    expect(res.disks).toEqual([
      {
        fs: 'C:',
        mount: 'C:\\',
        totalBytes: 1_000,
        usedBytes: 400,
        freeBytes: 600,
        percentUsed: 40,
      },
    ]);
  });

  it('falha de coleta vira campo null, nunca exceção', async () => {
    mocked.cpu.mockRejectedValue(new Error('sem cpu'));
    mocked.mem.mockRejectedValue(new Error('sem memória'));
    mocked.fsSize.mockRejectedValue(new Error('sem disco'));
    const res = await new MetricsService().getSystemMetrics();
    expect(res).toEqual({ cpu: null, memory: null, disks: null });
  });

  it('falha parcial preserva as seções que funcionaram', async () => {
    mocked.currentLoad.mockRejectedValue(new Error('sem carga'));
    mocked.fsSize.mockResolvedValue([]);
    const res = await new MetricsService().getSystemMetrics();
    expect(res.cpu).toBeNull();
    expect(res.memory?.percentUsed).toBe(75);
    expect(res.disks).toEqual([]);
  });
});
