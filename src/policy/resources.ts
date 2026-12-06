import { execFile } from 'node:child_process';
import { readFile, statfs } from 'node:fs/promises';
import { cpus, homedir, loadavg, platform, totalmem } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ResourceLimits } from '../contracts/factory-config.ts';

/** One reading of the host. A number is undefined when it could not be read. */
export interface HostLoad {
  /**
   * How busy the CPU is: busy CPU time over all CPU time across every core, sampled over
   * CPU_SAMPLE_MS (0 idle, 1 every core busy). Not the load average: on macOS that counts
   * threads that are not using the CPU and lags bursts by minutes, so it held the queue while
   * half the CPU sat idle.
   */
  loadPerCore?: number;
  /**
   * The 1-minute load average divided by the core count, uncapped: 1 is one runnable process per
   * core, 4 is badly oversubscribed. Unlike `loadPerCore` it sees queued work, not only busy time.
   */
  loadAvgPerCore?: number;
  /**
   * Memory the system can hand out without swapping, in GB: free plus purgeable and file-cache
   * pages on macOS (`vm_stat`), `MemAvailable` on Linux; macOS's `kern.memorystatus_level` when
   * neither can be read.
   */
  hostMemoryFreeGb?: number;
  /** Swap-out rate over CPU_SAMPLE_MS, in MB/s. High while the machine thrashes, whatever is free. */
  swapOutMbPerSec?: number;
  /** Docker VM memory not used by containers (`docker info` total minus `docker stats`), in GB. */
  dockerMemoryFreeGb?: number;
  /** Free space on the disk holding the factory (the home directory's), in GB. */
  diskFreeGb?: number;
  /** False only when `docker info` failed: no Run could start. */
  dockerReachable?: boolean;
}

export type ResourceVerdict = { ok: true } | { ok: false; reason: string };

const gb = (n: number): string => n.toFixed(1);

/**
 * Whether the host has room for one more Run. A reading that could not be taken proves nothing,
 * so it never holds Runs back on its own; only an unreachable Docker does.
 */
export const checkResources = (load: HostLoad, limits: ResourceLimits): ResourceVerdict => {
  if (load.dockerReachable === false) return { ok: false, reason: 'Docker is not reachable' };
  const reasons: string[] = [];
  if (
    load.dockerMemoryFreeGb !== undefined &&
    load.dockerMemoryFreeGb < limits.minDockerMemoryFreeGb
  ) {
    reasons.push(
      `Docker memory ${gb(load.dockerMemoryFreeGb)} GB free < ${limits.minDockerMemoryFreeGb} GB`,
    );
  }
  if (load.hostMemoryFreeGb !== undefined && load.hostMemoryFreeGb < limits.minHostMemoryFreeGb) {
    reasons.push(
      `host memory ${gb(load.hostMemoryFreeGb)} GB free < ${limits.minHostMemoryFreeGb} GB`,
    );
  }
  if (load.swapOutMbPerSec !== undefined && load.swapOutMbPerSec > limits.maxSwapOutMbPerSec) {
    reasons.push(`host is swapping: ${Math.round(load.swapOutMbPerSec)} MB/s`);
  }
  if (load.diskFreeGb !== undefined && load.diskFreeGb < limits.minDiskFreeGb) {
    reasons.push(`disk ${gb(load.diskFreeGb)} GB free < ${limits.minDiskFreeGb} GB`);
  }
  if (load.loadPerCore !== undefined && load.loadPerCore > limits.maxLoadPerCore) {
    reasons.push(`CPU load ${load.loadPerCore.toFixed(2)} per core > ${limits.maxLoadPerCore}`);
  }
  if (load.loadAvgPerCore !== undefined && load.loadAvgPerCore > limits.maxLoadAvgPerCore) {
    reasons.push(
      `load average ${load.loadAvgPerCore.toFixed(2)} per core > ${limits.maxLoadAvgPerCore}`,
    );
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reason: reasons.join('; ') };
};

const BYTES_PER_GB = 1024 ** 3;
const UNIT_BYTES: Record<string, number> = {
  b: 1,
  kb: 1000,
  mb: 1000 ** 2,
  gb: 1000 ** 3,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
};

/** `1.5GiB`, `512MiB`, `0B` -> bytes; undefined for anything else. */
export const parseSize = (text: string): number | undefined => {
  const match = text.trim().match(/^([\d.]+)\s*([a-z]+)$/i);
  const unit = match?.[2] ? UNIT_BYTES[match[2].toLowerCase()] : undefined;
  const value = Number(match?.[1]);
  return unit !== undefined && Number.isFinite(value) ? value * unit : undefined;
};

export interface HostProcesses {
  /** `sysctl -n <name>` stdout. */
  sysctl: (name: string) => Promise<string>;
  /** `docker <args>` stdout; rejects on a non-zero exit. */
  docker: (args: string[]) => Promise<string>;
}

/** Cumulative CPU time of one core, in ms, as `os.cpus()[n].times` gives it. */
export interface CpuTimes {
  user: number;
  nice: number;
  sys: number;
  idle: number;
  irq: number;
}

export interface HostOs {
  /** One entry per core. */
  cpuTimes: () => CpuTimes[];
  sleep: (ms: number) => Promise<unknown>;
  /** 1-minute load average; absent in tests that do not read it. */
  loadAvg1?: () => number;
  totalmem: () => number;
  /** Memory pressure now; absent in tests, and then macOS's `kern.memorystatus_level` is used. */
  vm?: () => Promise<VmSample>;
  /** Free GB on the factory's disk; absent in tests that do not read it. */
  diskFreeGb?: () => Promise<number>;
}

/** One look at the virtual memory: what can be handed out, and the swap-out counter so far. */
export interface VmSample {
  availableGb?: number;
  /** Cumulative bytes swapped out since boot. */
  swapOutBytes?: number;
}

/** `vm_stat` output -> sample. Available = free + speculative + purgeable + file-backed pages. */
export const parseVmStat = (text: string): VmSample => {
  const pageSize = Number(text.match(/page size of (\d+) bytes/)?.[1]);
  const pages = (name: string): number | undefined => {
    const m = text.match(new RegExp(`^${name}:\\s+(\\d+)\\.`, 'm'));
    return m ? Number(m[1]) : undefined;
  };
  if (!(pageSize > 0)) return {};
  const parts = ['Pages free', 'Pages speculative', 'Pages purgeable', 'File-backed pages'].map(
    pages,
  );
  const swapouts = pages('Swapouts');
  return {
    ...(parts.every((p) => p !== undefined) && {
      availableGb: ((parts as number[]).reduce((a, b) => a + b, 0) * pageSize) / BYTES_PER_GB,
    }),
    ...(swapouts !== undefined && { swapOutBytes: swapouts * pageSize }),
  };
};

/** `/proc/meminfo` and `/proc/vmstat` text -> sample. */
export const parseProcVm = (meminfo: string, vmstat: string): VmSample => {
  const kb = Number(meminfo.match(/^MemAvailable:\s+(\d+) kB/m)?.[1]);
  const out = Number(vmstat.match(/^pswpout (\d+)/m)?.[1]);
  return {
    ...(Number.isFinite(kb) && { availableGb: (kb * 1024) / BYTES_PER_GB }),
    ...(Number.isFinite(out) && { swapOutBytes: out * 4096 }),
  };
};

const readVm = async (): Promise<VmSample> => {
  if (platform() === 'darwin') {
    const text = await new Promise<string>((resolve, reject) =>
      execFile('vm_stat', (e, stdout) => (e ? reject(e) : resolve(stdout))),
    );
    return parseVmStat(text);
  }
  const [meminfo, vmstat] = await Promise.all([
    readFile('/proc/meminfo', 'utf8'),
    readFile('/proc/vmstat', 'utf8'),
  ]);
  return parseProcVm(meminfo, vmstat);
};

/** MB/s swapped out between two counter readings `ms` apart; undefined when it proves nothing. */
export const swapOutRate = (before: number, after: number, ms: number): number | undefined => {
  if (!(ms > 0) || !(after >= before)) return undefined;
  return (after - before) / 1e6 / (ms / 1000);
};

/** Free and total GB of the disk holding `path`. */
export const readDisk = async (path = homedir()): Promise<{ freeGb: number; totalGb: number }> => {
  const s = await statfs(path);
  return {
    freeGb: (s.bavail * s.bsize) / BYTES_PER_GB,
    totalGb: (s.blocks * s.bsize) / BYTES_PER_GB,
  };
};

const realOs: HostOs = {
  cpuTimes: () => cpus().map((c) => c.times),
  loadAvg1: () => loadavg()[0] ?? Number.NaN,
  sleep,
  totalmem,
  vm: readVm,
  diskFreeGb: async () => (await readDisk()).freeGb,
};

/** How long the CPU is watched for one reading. */
export const CPU_SAMPLE_MS = 1000;

const coreTime = (t: CpuTimes): number => t.user + t.nice + t.sys + t.idle + t.irq;

/**
 * Busy share of the CPU time that passed between two samples, over every core. Undefined when
 * the samples do not describe the same cores or no time passed: such a reading proves nothing.
 */
export const cpuBusy = (before: CpuTimes[], after: CpuTimes[]): number | undefined => {
  if (before.length === 0 || before.length !== after.length) return undefined;
  let elapsed = 0;
  let idle = 0;
  after.forEach((a, i) => {
    const b = before[i] as CpuTimes;
    elapsed += coreTime(a) - coreTime(b);
    idle += a.idle - b.idle;
  });
  if (!(elapsed > 0) || idle < 0 || idle > elapsed) return undefined;
  return (elapsed - idle) / elapsed;
};

const settle = async <T>(read: (() => Promise<T>) | undefined): Promise<T | undefined> => {
  try {
    return await read?.();
  } catch {
    return undefined;
  }
};

/** Watches the CPU and the swap-out counter over one sample window. */
const sampleHost = async (
  os: HostOs,
): Promise<{ busy?: number; vm?: VmSample; swapOutMbPerSec?: number }> => {
  const vmBefore = await settle(os.vm);
  let busy: number | undefined;
  try {
    const before = os.cpuTimes();
    await os.sleep(CPU_SAMPLE_MS);
    busy = cpuBusy(before, os.cpuTimes());
  } catch {
    // Unreadable CPU: it stays unknown.
  }
  const vm = await settle(os.vm);
  const rate =
    vmBefore?.swapOutBytes !== undefined && vm?.swapOutBytes !== undefined
      ? swapOutRate(vmBefore.swapOutBytes, vm.swapOutBytes, CPU_SAMPLE_MS)
      : undefined;
  return {
    ...(busy !== undefined && { busy }),
    ...(vm && { vm }),
    ...(rate !== undefined && { swapOutMbPerSec: rate }),
  };
};

/** Reads the host. Every process is injected so tests never touch the machine. */
export const readHostLoad = async (
  { sysctl, docker }: HostProcesses,
  os: HostOs = realOs,
): Promise<HostLoad> => {
  // The CPU is watched while the other readings are taken, so the sample adds no time to them.
  const sample = sampleHost(os);
  const load = await readMemory({ sysctl, docker }, os);
  try {
    const free = await os.diskFreeGb?.();
    if (free !== undefined && Number.isFinite(free) && free >= 0) load.diskFreeGb = free;
  } catch {
    // Unreadable: the disk stays unknown and never holds the queue.
  }
  const { busy, vm, swapOutMbPerSec } = await sample;
  if (vm?.availableGb !== undefined) load.hostMemoryFreeGb = vm.availableGb;
  if (swapOutMbPerSec !== undefined) load.swapOutMbPerSec = swapOutMbPerSec;
  try {
    const avg = os.loadAvg1?.();
    const cores = os.cpuTimes().length;
    if (avg !== undefined && Number.isFinite(avg) && avg >= 0 && cores > 0) {
      load.loadAvgPerCore = avg / cores;
    }
  } catch {
    // Unreadable: the load average stays unknown and never holds the queue.
  }
  return busy === undefined ? load : { loadPerCore: busy, ...load };
};

const readMemory = async ({ sysctl, docker }: HostProcesses, os: HostOs): Promise<HostLoad> => {
  const load: HostLoad = {};

  try {
    const text = (await sysctl('kern.memorystatus_level')).trim();
    const level = text === '' ? Number.NaN : Number(text);
    if (Number.isFinite(level) && level >= 0 && level <= 100) {
      load.hostMemoryFreeGb = (level / 100) * (os.totalmem() / BYTES_PER_GB);
    }
  } catch {
    // Not macOS, or sysctl failed: host memory stays unknown.
  }

  let total: number | undefined;
  try {
    const bytes = Number((await docker(['info', '--format', '{{.MemTotal}}'])).trim());
    load.dockerReachable = true;
    if (Number.isFinite(bytes) && bytes > 0) total = bytes;
  } catch {
    load.dockerReachable = false;
    return load;
  }
  if (total !== undefined) {
    try {
      const out = await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}']);
      let used = 0;
      for (const line of out.split('\n').filter((l) => l.trim() !== '')) {
        // "512MiB / 7.65GiB": the first part is what the container uses.
        const bytes = parseSize(line.split('/')[0] ?? '');
        if (bytes === undefined) throw new Error(`unreadable docker stats line: ${line}`);
        used += bytes;
      }
      load.dockerMemoryFreeGb = (total - used) / BYTES_PER_GB;
    } catch {
      // Stats failed or were unreadable: Docker memory stays unknown.
    }
  }
  return load;
};
