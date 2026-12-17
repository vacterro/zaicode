import { availableParallelism, cpus, freemem } from "node:os";

interface QueueSample {
  cpus: number;
  idle: number;
  freeBytes: number;
  processes: number;
  running: number;
  age: number;
}

export function queueCapacity(sample: QueueSample): number {
  const cpu = Math.floor(sample.cpus * sample.idle);
  const memory = Math.floor(sample.freeBytes / 1024 ** 3);
  const spare = sample.cpus - 1 - Math.max(sample.processes, sample.running);
  // 短队列先留一半余量，等待超过一个心跳时再使用全部空闲容量。
  const headroom = Math.max(0, Math.min(cpu, memory, spare));
  return Math.max(1, sample.running + Math.ceil(headroom * (sample.age < 30_000 ? 0.5 : 1)));
}

function cpuTimes() {
  let total = 0;
  let idle = 0;
  for (const { times } of cpus()) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { total, idle };
}

export function createQueueCapacityReader(readProcesses: () => Promise<number>) {
  const sample = createHostCapacityReader();
  return async (running: number, age: number) => sample(await readProcesses(), running, age);
}

export function createHostCapacityReader() {
  let previous = cpuTimes();
  let idle = 1;
  let sampled = Date.now();
  return (processes: number, running: number, age: number) => {
    const now = Date.now();
    if (now - sampled >= 1000) {
      const current = cpuTimes();
      const elapsed = current.total - previous.total;
      if (elapsed > 0) idle = (current.idle - previous.idle) / elapsed;
      previous = current;
      sampled = now;
    }
    return queueCapacity({ running, age, cpus: availableParallelism(), idle, freeBytes: freemem(), processes });
  };
}
