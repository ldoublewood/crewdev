/** 最近最少使用（LRU）缓存，支持过期时间。Map 的插入顺序就是使用顺序，最前面的最久未使用。 */
export class LRUCache {
  #capacity;
  #ttl;
  #now;
  #entries = new Map();

  constructor(capacity, { ttl = Infinity, now = Date.now } = {}) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity 必须是正整数');
    this.#capacity = capacity;
    this.#ttl = ttl;
    this.#now = now;
  }

  #purge() {
    const now = this.#now();
    for (const [key, entry] of this.#entries) if (now - entry.at >= entry.ttl) this.#entries.delete(key);
  }

  get size() {
    this.#purge();
    return this.#entries.size;
  }

  has(key) {
    this.#purge();
    return this.#entries.has(key);
  }

  get(key) {
    if (!this.has(key)) return undefined;
    const entry = this.#entries.get(key);
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key, value, ttl = this.#ttl) {
    this.#purge();
    this.#entries.delete(key);
    if (this.#entries.size >= this.#capacity) this.#entries.delete(this.#entries.keys().next().value);
    this.#entries.set(key, { value, ttl, at: this.#now() });
    return this;
  }

  delete(key) {
    this.#purge();
    return this.#entries.delete(key);
  }
}
