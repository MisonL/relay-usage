// test/helpers/fake-cache.js — Cache API 假实现（仅测试）。
// 只实现短缓存用到的 match(url-string) / put(url-string, Response)；
// store 保留原始响应体与头，便于断言缓存键与 TTL；stats 统计 cache 操作次数。
export function fakeCache({ putThrows = false, matchThrows = false } = {}) {
  const store = new Map();
  const stats = { match: 0, put: 0 };
  return {
    store,
    stats,
    async match(key) {
      stats.match += 1;
      if (matchThrows) throw new Error("cache match unavailable");
      const hit = store.get(String(key));
      if (!hit) return null;
      return new Response(hit.body, { headers: hit.headers });
    },
    async put(key, res) {
      stats.put += 1;
      if (putThrows) throw new Error("cache put unavailable");
      store.set(String(key), { body: await res.text(), headers: Object.fromEntries(res.headers) });
    },
  };
}

// 解析 store 里唯一 / 全部条目的 JSON 体（只用于测试断言）。
export function cacheBodies(fake) {
  return [...fake.store.values()].map((v) => JSON.parse(v.body));
}
