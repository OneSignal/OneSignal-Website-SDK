export function wrapRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function wrapDb<S extends { [K in keyof S]: { key: IDBValidKey; value: unknown } }>(
  raw: IDBDatabase,
) {
  const store = (name: string, mode?: IDBTransactionMode) =>
    raw.transaction(name, mode).objectStore(name);
  return {
    get: async <K extends keyof S & string>(
      s: K,
      k: S[K]['key'],
    ): Promise<S[K]['value'] | undefined> => wrapRequest(store(s).get(k)),
    getAll: async <K extends keyof S & string>(s: K): Promise<S[K]['value'][]> =>
      wrapRequest(store(s).getAll()),
    put: async <K extends keyof S & string>(s: K, v: S[K]['value']) =>
      wrapRequest(store(s, 'readwrite').put(v)),
    // The get and the put share one readwrite transaction, so no other write can
    // run between them. The put starts in onsuccess, before the transaction can
    // auto-commit.
    update: <K extends keyof S & string>(
      s: K,
      k: S[K]['key'],
      fn: (current: S[K]['value'] | undefined) => S[K]['value'] | undefined,
    ) =>
      new Promise<undefined>((resolve, reject) => {
        const objectStore = store(s, 'readwrite');
        const tx = objectStore.transaction;
        const req = objectStore.get(k);
        req.onsuccess = () => {
          const next = fn(req.result);
          if (next !== undefined) objectStore.put(next);
        };
        tx.oncomplete = () => resolve(undefined);
        // tx.error is still null when onerror fires; a failed request aborts the
        // transaction, and onabort has the error.
        tx.onabort = () => reject(tx.error);
      }),
    delete: async <K extends keyof S & string>(s: K, k: S[K]['key']) =>
      wrapRequest(store(s, 'readwrite').delete(k)),
    clear: async <K extends keyof S & string>(s: K) => wrapRequest(store(s, 'readwrite').clear()),
    close: () => raw.close(),
    get objectStoreNames() {
      return raw.objectStoreNames;
    },
  };
}

export function openDB(
  name: string,
  version: number | undefined,
  callbacks?: {
    upgrade?: (
      db: IDBDatabase,
      oldVersion: number,
      newVersion: number | null,
      tx: IDBTransaction,
    ) => void;
    blocked?: () => void;
    terminated?: () => void;
    versionchange?: () => void;
  },
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = (e) =>
      callbacks?.upgrade?.(
        req.result,
        e.oldVersion,
        e.newVersion,
        req.transaction!, // per indexeddb spec, transaction is always defined for onupgradeneeded
      );
    req.onsuccess = () => {
      const db = req.result;
      if (callbacks?.terminated) db.onclose = callbacks.terminated;
      // An open connection blocks a newer SDK's upgrade until it closes.
      db.onversionchange = () => {
        db.close();
        callbacks?.versionchange?.();
      };
      resolve(db);
    };
    // A newer SDK already upgraded the DB (another tab, or a rollback); open it as is.
    req.onerror = () =>
      req.error?.name === 'VersionError'
        ? resolve(openDB(name, undefined, callbacks))
        : reject(req.error);
    req.onblocked = () => callbacks?.blocked?.();
  });
}
