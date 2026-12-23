// Ограничение параллельности: сессии стенда и один диалог на тестового оператора.

export class Semaphore {
  private waiters: { resolve: () => void; owner: string }[] = [];
  private holders = new Map<string, number>();

  /**
   * onChange — вместо раздачи по порядку: семафор сообщает, что кто-то ждёт или место освободилось, а кому его отдать,
   * решает владелец через grant.
   */
  constructor(
    public capacity: number,
    private onChange?: () => void,
  ) {}

  get used(): number {
    let n = 0;
    for (const v of this.holders.values()) n += v;
    return n;
  }

  get queued(): number {
    return this.waiters.length;
  }

  owners(): string[] {
    return [...this.holders.keys()];
  }

  tryAcquire(owner: string): boolean {
    if (this.used >= this.capacity) return false;
    this.holders.set(owner, (this.holders.get(owner) ?? 0) + 1);
    return true;
  }

  acquire(owner: string, signal?: AbortSignal): Promise<void> {
    // Уже отменённое ожидание не занимает свободный слот и не встаёт в очередь: события abort для него больше не будет.
    if (signal?.aborted) return Promise.reject(new Error('Ожидание сессии прервано'));
    if (!this.onChange && this.tryAcquire(owner)) return Promise.resolve();
    const ready = new Promise<void>((resolve, reject) => {
      const w = {
        owner,
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error('Ожидание сессии прервано'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(w);
    });
    this.onChange?.();
    return ready;
  }

  /** Отдаёт свободное место ожидающему владельцу; false — мест нет или он больше не ждёт. */
  grant(owner: string): boolean {
    const w = this.waiters.find((x) => x.owner === owner);
    if (!w || !this.tryAcquire(owner)) return false;
    this.waiters = this.waiters.filter((x) => x !== w);
    w.resolve();
    return true;
  }

  release(owner: string): void {
    const n = this.holders.get(owner) ?? 0;
    if (n <= 1) this.holders.delete(owner);
    else this.holders.set(owner, n - 1);
    if (this.onChange) return this.onChange();
    while (this.waiters.length && this.used < this.capacity) {
      const w = this.waiters.shift()!;
      this.holders.set(w.owner, (this.holders.get(w.owner) ?? 0) + 1);
      w.resolve();
    }
  }
}

/** Последовательное выполнение по ключу: в один диалог — по одному запросу. */
export class KeyedMutex {
  private tails = new Map<string, Promise<void>>();
  private busy = new Set<string>();

  isBusy(key: string): boolean {
    return this.busy.has(key);
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    this.busy.add(key);
    try {
      return await fn();
    } finally {
      this.busy.delete(key);
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
